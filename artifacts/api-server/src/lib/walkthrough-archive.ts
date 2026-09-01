import { eq } from "drizzle-orm";
import {
  db,
  projectsTable,
  reportsTable,
  walkthroughArchivesTable,
} from "@workspace/db";
import {
  MAX_WALKTHROUGH_BYTES,
  videoExtensionOf,
} from "@workspace/video-upload";
import type { WalkthroughUploadResult } from "./dropbox-client";
import { MAX_SLUG_SEGMENT, slugifyProjectName } from "./report-filenames";
import { containedIn } from "./report-artifacts";
import { VIDEOS_DIR } from "./storage-paths";
import { captureJobError } from "./observability";
import { logger } from "./logger";

/**
 * Put the walkthrough behind a finished report into TME's Dropbox, so the
 * footage survives the server that made it.
 *
 * WHY THIS IS A STEP IN THE JOB AND NOT A SWEEPER, which is the shape the rest
 * of the Dropbox work in this codebase takes and therefore the shape a reader
 * expects. The sweeper shape was designed, reviewed and rejected, and the
 * reasons are worth keeping because they are the reasons not to "improve" this
 * into one later:
 *
 *   - A queue means the local file must SURVIVE past the job, which means
 *     `discardVideo` stops running on success, which means a fourth class in
 *     `sweepOrphanedVideos`'s keep set. Omission from that keep set is a delete
 *     order, and the file is the only surviving record of the footage.
 *   - It means a pending population on a 10GB disk holding files of up to
 *     500MB. `failed-video-retention.ts` already argues, with numbers, that a
 *     time window is the wrong bound for exactly this population, and a second
 *     byte budget beside its own would not compose: pending bytes are invisible
 *     to `totalFailedBytes` but do reduce `freeBytes`, so under a Dropbox outage
 *     the archive backlog silently evicts every project manager's Retry.
 *   - It means the old image, still running through a deploy, calls
 *     `discardVideo` and sweeps without the fourth class. So does a rollback.
 *     Both delete pending footage, and neither is a state a test can reach.
 *
 * WHAT IT COSTS INSTEAD, said plainly: a walkthrough filmed while Dropbox is
 * unreachable is NOT archived, and is not retried. That is the whole trade. It
 * is acceptable because the failure is bounded, loud, and strictly better than
 * today, where no walkthrough is ever archived at all. Making it survive an
 * outage is real work with a real disk hazard, and it is a card of its own
 * rather than a paragraph in this one.
 *
 * The report is never at risk. Every path here is best-effort: this module does
 * not throw, and the job's outcome does not depend on it.
 */

/**
 * Where the archiver writes, and whether it is running at all.
 *
 * A MODULE-LEVEL RUNTIME SIGNAL, NOT AN ENVIRONMENT READ AT THE CALL SITE, and
 * that distinction is load-bearing rather than stylistic. `dropbox-sync-runner`
 * states the same rule for delivery: credentials being present says the server
 * COULD archive, not that anything is configured to. Reading `process.env`
 * where the decision is made would let a half-configured deployment answer
 * "archiving is on" while nothing had ever validated the destination.
 */
let destination: WalkthroughArchiveDestination | null = null;

export type WalkthroughArchiveDestination = {
  /** The folder inside the client's account, already validated. */
  videoFolder: string;
  upload: WalkthroughUploader;
};

/** The methods this needs from the Dropbox client. */
export interface WalkthroughUploader {
  ensureFolder(folderPath: string, signal: AbortSignal): Promise<void>;
  uploadLargeFile(
    dropboxPath: string,
    localPath: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<WalkthroughUploadResult>;
}

export function setWalkthroughArchiveDestination(
  next: WalkthroughArchiveDestination | null,
): void {
  destination = next;
}

/** Whether a finished job's walkthrough will be sent anywhere. */
export function isWalkthroughArchiveRunning(): boolean {
  return destination !== null;
}

/**
 * Where the archiver writes, for a reader that needs the folder itself.
 *
 * The retention purge is the caller: it compares each recorded path against the
 * folder currently configured, and that folder must be the one the archiver
 * validated at boot rather than a fresh read of `process.env`. A half
 * configured deployment would otherwise let the purge answer questions about a
 * destination nothing had checked.
 */
export function walkthroughArchiveDestination(): WalkthroughArchiveDestination | null {
  return destination;
}

/**
 * How long one walkthrough may spend uploading before it is abandoned.
 *
 * THIS IS SPENT INSIDE THE JOB QUEUE, whose concurrency is deliberately 1, so
 * it is time no other project manager's report is being built. That is what
 * bounds it, and it is why the number is argued rather than inherited from the
 * PDF path's 120 seconds.
 *
 * Five minutes carries a 500MB worst case at about 14 Mbit/s, and the link
 * being measured is Render to Dropbox, datacentre to datacentre, not the
 * cellular link the PM filmed over. A walkthrough that cannot clear that is
 * abandoned rather than allowed to hold the queue: report generation is the
 * product, archiving is insurance on it, and insurance does not get to stop the
 * thing it insures.
 */
export const ARCHIVE_DEADLINE_MS = 5 * 60_000;

/**
 * One Dropbox folder path, reduced to what a comparison may look at.
 *
 * NFC BEFORE ANYTHING ELSE. Dropbox normalises paths to NFC, so "/Réports"
 * typed with a precomposed e-acute and "/Réports/Videos" typed with a combining
 * accent are the SAME folder to Dropbox and two different strings here. Without
 * this the collision guard returns null on that pair, the boot arms, and
 * walkthroughs are filed inside the folder a general contractor reads, which is
 * the exact outcome that guard exists to prevent.
 *
 * Lower-cased because Dropbox is case-insensitive, so a difference in case is
 * not a difference in folder.
 *
 * EXPORTED SO THERE IS ONE COPY. The retention purge compares a recorded path
 * against the configured folder and needs the identical rule; a second
 * hand-written normaliser is the drift this repository has been bitten by
 * before, and the failure would be silent in the direction that deletes things.
 */
export function normaliseDropboxFolder(value: string): string {
  return value
    .normalize("NFC")
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
}

/**
 * The whole tail every walkthrough filename carries, and nothing else this
 * product writes to Dropbox does.
 *
 * `walkthroughRelativePath` below builds `<slug>-report-<id>-walkthrough`, or
 * `report-<id>-walkthrough` when the slug is empty, and then appends an
 * extension only when `videoExtensionOf` recognised one. So BOTH the
 * extensionless and the `.mov`/`.mp4` forms are real output and this has to
 * accept both. `dropboxRelativePdfPath`, the only other generator pointed at
 * this account, always ends `.pdf`, and `pdf` is not a key of
 * `VIDEO_EXTENSION_MIME_TYPES`, so no PDF can satisfy it.
 *
 * IT REQUIRES THE REPORT ID, NOT MERELY THE WORD. An earlier version tested
 * `endsWith("-walkthrough")`, which is a weaker rule than the emitter's and let
 * three shapes through that the emitter cannot produce: a bare `-walkthrough`
 * with no stem, `x.pdf-walkthrough`, and a FOLDER named `<anything>-walkthrough`.
 * The last one is the one that mattered. `files/delete_v2` is recursive on a
 * folder, so a row whose id named such a folder would have taken the whole
 * jobsite folder, the delivered report with it. Requiring `report-<digits>-`
 * costs nothing (every real name has it) and closes all three.
 */
const WALKTHROUGH_STEM_PATTERN = /(^|-)report-\d+-walkthrough$/;

/**
 * Whether a recorded Dropbox path names something the archiver wrote.
 *
 * WHAT THIS IS FOR, said exactly. The retention purge is the only code in the
 * product that deletes from the client's account, and it used to have two
 * independent reasons to believe a row was safe to act on: the id fence, and the
 * fact that the video folder could not contain a report. The second one is gone,
 * because the walkthrough now lives in the reports folder on purpose, and
 * "inside the configured folder" therefore excludes nothing it used to exclude.
 *
 * So the boundary moves to the axis that did NOT move. A path's FOLDER is now
 * shared; a path's FILENAME still tells the two generators apart, and it does so
 * no matter where the client moves their folders next.
 *
 * IT IS A CORRUPTION TRIPWIRE, NOT PROOF OF PROVENANCE, and the difference
 * matters enough to say. `walkthrough_archives` has no foreign keys, so a row
 * can name anything; this rejects a row whose path was never shaped by
 * `walkthroughRelativePath`, which is the realistic corruption, and it cannot
 * tell you that the Dropbox object at that id is still the file the row meant.
 * Only `dropbox_id` plus `parent_rev` answers that, and both are still required.
 *
 * IT IS CHECKED BESIDE CONTAINMENT, NEVER INSTEAD OF IT. The two answer
 * different questions and neither implies the other:
 * `/Elsewhere/site-4/site-report-7-walkthrough.mp4` has a perfect filename and
 * points nowhere near the configured folder. Containment says WHERE, this says
 * WHAT, and the pass counts and reports them separately so a corrupt row can
 * never be logged as the folder having moved.
 *
 * IT IS EXPRESSED HERE AND NOT IN THE SQL, deliberately, against this module's
 * own general rule that a refusal knowable from a row belongs in the query. The
 * extension set lives in `@workspace/video-upload` and is the single closure
 * that keeps `.mkv` out rather than mapped to a container it is not; a Postgres
 * regex spelling of it would be a second hand-written rule that must agree with
 * the first, and this repository has already had a pair like that disagree
 * (`btrim` strips spaces, `trim` strips tabs, and a tab-only revision passed one
 * and was refused by the other). What makes a JavaScript refusal affordable here
 * is the gap the module already relies on for strays: the read window is ten
 * times the delete window, so refused rows do not starve the valid rows behind
 * them.
 *
 * THAT GAP IS A CUSHION, NOT A PROOF, and an earlier version of this sentence
 * claimed more. The read is `MAX_ROWS_READ_PER_PASS` rows ordered oldest first,
 * and a refusal in code neither marks nor advances past a row, so once refused
 * rows FILL the read window the valid rows behind them are unreachable on every
 * tick for ever. The bound is therefore the window, not the ratio: it takes five
 * thousand corrupt rows to starve the pass, against a population of roughly a
 * hundred a year, so the table would have to be almost entirely corrupt. That is
 * the honest statement of the limit, and it is the price of not writing this
 * grammar twice.
 */
export function isWalkthroughFilename(dropboxPath: string): boolean {
  // NFC FIRST, the same rule and the same reason as `normaliseDropboxFolder`
  // below, which this function used to skip. Dropbox normalises to NFC, and
  // without it U+212A KELVIN SIGN lower-cases to `k`, so `x-wal<U+212A>through`
  // satisfied a case-folded suffix test while being a different file to Dropbox
  // and to a person reading the folder. NFC folds that singleton to `K` before
  // anything else looks at it.
  const normalised = dropboxPath.normalize("NFC");
  // TRIMMED, because `videoExtensionOf` trims before matching and this slices
  // by the length of what it returns. Reading two different strings meant a
  // trailing space cut `mov ` off `x-walkthrough.mov `, leaving the dot on the
  // stem. It failed closed, which is why it was only ever a refusal of a real
  // archive rather than an acceptance, but two functions in one file disagreeing
  // about what the string is guarantees nothing about the direction.
  // NO `if (name === "") return false` HERE. There used to be, and a mutation
  // battery deleted it with every test still green, because the pattern below
  // rejects the empty string on its own. A guard line that cannot be made to
  // fail is not a guard, it is a comment that looks like one, and the test for
  // the empty leaf is honest about testing the outcome rather than that line.
  const name = normalised.slice(normalised.lastIndexOf("/") + 1).trim();
  // The extension is stripped through the SAME closure that put it there, so
  // the accepted set cannot drift from the emitted set. A name with a dot whose
  // extension is not a known video extension keeps the dot, and then fails the
  // pattern below rather than being quietly accepted.
  const extension = videoExtensionOf(name);
  const stem =
    extension === null ? name : name.slice(0, -(extension.length + 1));
  // ANCHORED ON THE WHOLE TAIL, never a `includes`. A guard written as a search
  // for something good is satisfied by any value that merely contains it, so
  // `report-7-walkthrough-notes.pdf` would pass a containment-style test.
  //
  // CASE FOLDED, for the reason `normaliseDropboxFolder` folds it below: Dropbox
  // is case-insensitive, so a difference in case is not a difference in file.
  //
  // An earlier version of this comment said "no test can make it fail", and a
  // mutation battery proved that wrong by deleting the fold and surviving. The
  // function is EXPORTED and takes a string, so an upper-cased name reaches it
  // directly whatever the emitter does; it is now pinned that way. What is true
  // is only that `walkthroughRelativePath` cannot produce one, because it
  // lower-cases the slug and `videoExtensionOf` lower-cases the extension. A
  // path re-recorded from Dropbox's own `path_display` carries the original
  // case, and without the fold that would be a real archive refused for ever,
  // silently.
  return WALKTHROUGH_STEM_PATTERN.test(stem.toLowerCase());
}

/**
 * Where one walkthrough goes, RELATIVE to the configured video folder.
 *
 * The folder carries the project id for the reason `dropboxRelativePdfPath`
 * gives at length: `projects.name` has no unique constraint and is created from
 * a project manager's free text, so "Willow Bend", "willow bend" and
 * "Willow-Bend" are routinely three separate jobsites, and keying the folder on
 * the slug alone would silently merge two real sites into one folder.
 *
 * THE EXTENSION COMES FROM `videoExtensionOf`, the same closure the upload gate
 * and the Gemini MIME resolution read, and never from a private list here. That
 * closure is what keeps `.mkv` out rather than mapped to a container it is not,
 * and a fourth copy of it is exactly the drift `video-upload.test.ts` exists to
 * fail on. A name whose extension is not in that set contributes none: guessing
 * a container is a lie a reader of the folder cannot see.
 */
export function walkthroughRelativePath(
  reportId: number,
  projectId: number,
  projectName: string | null,
  originalFilename: string,
): string {
  const slug = slugifyProjectName(projectName).slice(0, MAX_SLUG_SEGMENT);
  const folder = slug ? `${slug}-${projectId}` : `project-${projectId}`;
  const stem = slug
    ? `${slug}-report-${reportId}-walkthrough`
    : `report-${reportId}-walkthrough`;
  const extension = videoExtensionOf(originalFilename);
  return `${folder}/${stem}${extension ? `.${extension}` : ""}`;
}

export function joinVideoPath(videoFolder: string, relative: string): string {
  const root = videoFolder.replace(/^\/+|\/+$/g, "");
  if (root === "") {
    throw new Error(
      "the Dropbox video folder is empty; refusing to write to the top level of the account",
    );
  }
  return `/${root}/${relative}`;
}

type ArchiveSubject = {
  jobId: number;
  reportId: number;
  videoPath: string;
  originalFilename: string;
};

export type WalkthroughArchiveDeps = {
  destination?: WalkthroughArchiveDestination | null;
  /**
   * INJECTED SO THE BOUND CAN BE PROVEN TO EXIST, not so it can be tuned.
   *
   * A mutation battery replaced `AbortSignal.timeout(ARCHIVE_DEADLINE_MS)` with
   * a fresh `new AbortController().signal`, which never fires, and every test
   * stayed green: the deadline was a comment rather than a bound. There is no
   * way to watch a five minute timeout fire in a unit test, so the number
   * becomes a parameter and a test drives a few milliseconds of it. The
   * PRODUCTION value is still the constant below, asserted separately.
   */
  deadlineMs?: number;
  now?: () => Date;
  log?: Pick<typeof logger, "warn" | "info">;
  readJobsite?: (
    reportId: number,
  ) => Promise<{ projectId: number; projectName: string | null } | null>;
  record?: (row: ArchiveRecord) => Promise<void>;
};

/**
 * The jobsite a report belongs to, read through the REPORT rather than the job.
 *
 * `report_jobs.project_id` is NULL for a "New project" upload: the project is
 * created inside the report's own transaction and its id lands on `reports`,
 * never back on the job. Reading the job's column would give a null project id
 * for exactly the uploads that create a new jobsite, which is a large share of
 * them, and the anti-collision property above depends on that id.
 */
async function readJobsiteFromDb(
  reportId: number,
): Promise<{ projectId: number; projectName: string | null } | null> {
  const rows = await db
    .select({
      projectId: reportsTable.projectId,
      projectName: projectsTable.name,
    })
    .from(reportsTable)
    .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
    .where(eq(reportsTable.id, reportId))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Archive one finished job's walkthrough. NEVER THROWS.
 *
 * The caller is `job-runner`'s finalise, one statement before the unlink that
 * has always removed this file, and it is on the path a project manager is
 * waiting at the end of. A rejection escaping here would land in `drain`'s catch
 * and stall the queue for `DRAIN_RETRY_MS`, so every failure is a logged
 * non-event and the video is discarded exactly as it is today.
 *
 * THE RECORD IS WRITTEN AFTER THE UPLOAD AND BEFORE THE CALLER'S UNLINK, and the
 * order is the only thing standing between a file in the client's account and no
 * note of it. `mode: add` on the Dropbox side means a second attempt at the same
 * path is refused rather than silently overwriting the footage.
 *
 * A CRASH OR A DATABASE FAULT BETWEEN THE TWO LEAVES A FILE THE PURGE CANNOT
 * SEE, and an earlier version of this paragraph called that "one file rather
 * than a class of them", which was wrong in the direction that matters. The
 * realistic cause of the record failing is a Postgres blip or the pool's
 * statement bound, and those are correlated: during one, every finished report
 * uploads its walkthrough and fails to record it. So the residue is a class,
 * and what makes it recoverable is that the failure logs the Dropbox path it
 * could not record, under its own sentence, so somebody can find the files.
 */
export async function archiveWalkthrough(
  subject: ArchiveSubject,
  deps: WalkthroughArchiveDeps = {},
): Promise<"archived" | "skipped" | "failed"> {
  const target =
    deps.destination !== undefined ? deps.destination : destination;
  const log = deps.log ?? logger;
  if (target === null) return "skipped";

  try {
    // BEFORE THE OPEN, and refusing anything but `inside`. `video_path` is
    // unrestricted text on a row as old as this product, and `O_NOFOLLOW`
    // inside the client refuses only a symlinked FINAL component. Without this
    // a corrupt row or a support script turns a finished report into an upload
    // of an arbitrary readable file straight into the client's Dropbox.
    // `containedIn` also answers non-`inside` for a transient EMFILE on a path
    // that really is inside, which is why the outcome is "do not archive"
    // rather than anything that touches the file.
    const contained = await containedIn(VIDEOS_DIR, subject.videoPath);
    if (contained.kind !== "inside") {
      log.warn(
        { jobId: subject.jobId, containment: contained.kind },
        "a finished job names a walkthrough outside the video directory; not archiving it",
      );
      return "failed";
    }

    const jobsite = await (deps.readJobsite ?? readJobsiteFromDb)(
      subject.reportId,
    );
    if (jobsite === null) {
      log.warn(
        { jobId: subject.jobId, reportId: subject.reportId },
        "could not read the jobsite for a finished report; not archiving its walkthrough",
      );
      return "failed";
    }

    // FROZEN BEFORE ANY NETWORK CALL, the same discipline the PDF sweeper
    // applies to its own relative path. Computing it again after the upload
    // would let a folder edit between the two produce a record naming a
    // destination the bytes never went to.
    const relative = walkthroughRelativePath(
      subject.reportId,
      jobsite.projectId,
      jobsite.projectName,
      subject.originalFilename,
    );
    const dropboxPath = joinVideoPath(target.videoFolder, relative);
    const folderPath = dropboxPath.slice(0, dropboxPath.lastIndexOf("/"));

    const signal = AbortSignal.timeout(deps.deadlineMs ?? ARCHIVE_DEADLINE_MS);
    await target.upload.ensureFolder(folderPath, signal);
    const uploaded = await target.upload.uploadLargeFile(
      dropboxPath,
      subject.videoPath,
      MAX_WALKTHROUGH_BYTES,
      signal,
    );

    // THE RECORD FAILURE IS CAUGHT SEPARATELY FROM EVERYTHING ABOVE IT, and the
    // separation is the whole recovery story. By this line the bytes are in the
    // client's Dropbox: the general failure below would report "could not
    // archive", which is the opposite of what happened, and would say nothing
    // about the 500MB file now sitting there under a path nothing knows. This
    // branch names the path, so the purge card's blind spot has a paper trail.
    const record = deps.record ?? recordArchiveInDb;
    try {
      await record({
        jobId: subject.jobId,
        reportId: subject.reportId,
        dropboxPath,
        sizeBytes: uploaded.sizeBytes,
        // THE FENCE, recorded in the same statement as the path. The retention
        // purge deletes by this id and refuses a row without one, so a record
        // written without it names a file nothing can ever remove. The upload
        // itself already refuses to return without one, so this cannot be
        // partially populated.
        dropboxId: uploaded.id,
        dropboxRev: uploaded.rev,
        dropboxPathRoot: uploaded.pathRoot,
        archivedAt: (deps.now ?? (() => new Date()))(),
      });
    } catch (err) {
      log.warn(
        {
          err,
          jobId: subject.jobId,
          reportId: subject.reportId,
          dropboxPath,
          // THE FENCE, not only the path, and this is the one branch where that
          // distinction is the whole recovery. By this line the bytes are in the
          // client's Dropbox and no row names them, so nothing automated will
          // ever remove that file: the purge addresses a file by its id and
          // refuses a path outright. An operator cleaning up by hand needs the
          // id and the namespace, and this log line is the only place either
          // will ever exist.
          dropboxId: uploaded.id,
          dropboxRev: uploaded.rev,
          dropboxPathRoot: uploaded.pathRoot,
        },
        "a walkthrough reached the client's Dropbox but could not be recorded; the file is there and nothing else names it",
      );
      // SENT TO SENTRY, not only logged, and this is the one branch here that
      // earns it. Everywhere else a failure means the footage was not archived,
      // which is a bounded loss the module's docblock argues for accepting. This
      // branch means the bytes ARE in the client's account under a path no row
      // names, so nothing automated will ever remove them, and the realistic
      // cause is a Postgres blip that hits every finished report at once. A
      // grep-only trace of a correlated class of orphans in the client's storage
      // is not a trace.
      captureJobError(err, "walkthrough_archive_record", subject.jobId);
      return "failed";
    }

    log.info(
      {
        jobId: subject.jobId,
        reportId: subject.reportId,
        sizeBytes: uploaded.sizeBytes,
      },
      "archived a walkthrough to Dropbox",
    );
    return "archived";
  } catch (err) {
    // Deliberately one branch for every failure. The distinction the Dropbox
    // client draws between permanent and transient exists to drive a retry, and
    // there is no retry here: the video is about to be discarded either way, so
    // the only useful output is a log line an operator can find.
    log.warn(
      { err, jobId: subject.jobId, reportId: subject.reportId },
      "could not archive a walkthrough to Dropbox; the report is unaffected and the video is being discarded as usual",
    );
    return "failed";
  }
}

/** One row of `walkthrough_archives`, as this module writes it. */
export type ArchiveRecord = {
  jobId: number;
  reportId: number;
  dropboxPath: string;
  sizeBytes: number;
  dropboxId: string;
  dropboxRev: string;
  dropboxPathRoot: string | null;
  archivedAt: Date;
};

async function recordArchiveInDb(row: ArchiveRecord): Promise<void> {
  await db.insert(walkthroughArchivesTable).values(row);
}
