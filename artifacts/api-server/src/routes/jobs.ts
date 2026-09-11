import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { Router, Request, Response } from "express";
import { and, desc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import {
  db,
  reportJobsTable,
  projectsTable,
  MAX_REPORT_JOB_ATTEMPTS,
} from "@workspace/db";
import type { ReportJob } from "@workspace/api-zod";
import { VIDEOS_DIR } from "../lib/storage-paths";
import { containedIn } from "../lib/report-artifacts";
import { kickJobRunner } from "../lib/job-runner";
import { isRefusedWalkthroughMessage } from "../lib/refused-walkthrough";

const router = Router();

/**
 * The contract's `ReportJob`, on the wire.
 *
 * Annotating `jobShape` with it is the only thing that makes a required field
 * in `openapi.yaml` enforceable here: the client parses without validating and
 * every frontend fixture is an untyped literal, so nothing else fails when the
 * server stops sending one. The two timestamps are restated because the
 * generator coerces `date-time` into a `Date` for the client while the wire
 * carries the ISO text this route writes. `status` and `stage` are restated
 * for the opposite reason: both columns are `text` with no enum behind them,
 * so this route relays whatever the row holds and narrowing it here would be
 * an assertion nothing checks.
 */
type JobResponse = Omit<
  ReportJob,
  "created_at" | "updated_at" | "status" | "stage"
> & {
  created_at: string;
  updated_at: string;
  status: string;
  stage: string | null;
};

// How long a failed job stays on the home page before it ages out on its own.
// Long enough that a PM who uploaded at the end of a walkthrough still sees the
// failure the next morning, short enough that the panel does not become a log.
const FAILED_VISIBLE_MS = 24 * 60 * 60 * 1000;

/**
 * The name to show while the report does not exist yet.
 *
 * A job carries either an existing project or the name of one that will be
 * created when it succeeds, so this is a coalesce rather than a join alone.
 */
function jobShape(
  row: {
    job: typeof reportJobsTable.$inferSelect;
    projectName: string | null;
  },
  canRetry: boolean,
): JobResponse {
  return {
    id: row.job.id,
    status: row.job.status,
    stage: row.job.stage,
    project_name:
      row.projectName ?? row.job.newProjectName ?? "Unnamed project",
    report_id: row.job.reportId,
    error: row.job.error,
    created_at: row.job.createdAt.toISOString(),
    updated_at: row.job.updatedAt.toISOString(),
    can_retry: canRetry,
    // Derived from the sentence the runner stored, and guarded on `failed`
    // because nothing clears `error` when a job is requeued or when the
    // reclaim promotes one to succeeded.
    needs_new_recording:
      row.job.status === "failed" && isRefusedWalkthroughMessage(row.job.error),
  };
}

/**
 * Can this job be retried right now?
 *
 * THREE FACTS, and none of them is the retention policy. The row has failed,
 * the provider has not refused the recording itself, and the walkthrough is
 * still on disk. Restating the budget here would be a second copy of a rule
 * that lives in `failed-video-retention.ts`, and the two would drift in the
 * direction of a control that is offered and then refuses.
 *
 * It touches the filesystem, which is why it is a function rather than a
 * column: the file can go at any time, and the answer has to be about this
 * instant. The stats per response stay few because the LIST route bounds
 * itself to the caller's own failed jobs inside a 24 hour window; the detail
 * route has no such bound and answers about one row.
 *
 * It is NOT a lock, and the route does not treat it as one. Between this answer
 * and the press, the sweep can reclaim the file, which is what the retry's 409
 * is for.
 */
async function canRetryJob(
  job: typeof reportJobsTable.$inferSelect,
): Promise<boolean> {
  if (job.status !== "failed") return false;
  // The provider read these exact bytes and refused them, so the walkthrough
  // being on disk is true and beside the point: sending it again cannot work.
  if (isRefusedWalkthroughMessage(job.error)) return false;
  try {
    await fs.stat(job.videoPath);
    return true;
  } catch {
    return false;
  }
}

const baseSelect = () =>
  db
    .select({ job: reportJobsTable, projectName: projectsTable.name })
    .from(reportJobsTable)
    // left, not inner: a job that is creating a new project has no project row
    // yet, and dropping it from this list would make the PM's upload invisible
    // for the entire time it is processing.
    .leftJoin(projectsTable, eq(reportJobsTable.projectId, projectsTable.id));

// GET /api/jobs — what the home page's processing section shows.
//
// Scoped to the caller. The reports list deliberately shows everyone's reports,
// because a finished report is a team artefact, but an in-flight upload is not:
// another PM cannot act on someone else's failure and cannot re-upload a video
// they do not have. This is a view convenience, not a permission boundary.
router.get("/", async (req: Request, res: Response) => {
  try {
    const owner = req.user;
    if (!owner) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const rows = await baseSelect()
      .where(
        and(
          eq(reportJobsTable.createdBy, owner.id),
          // The dismissal is what took it off this list. The row survives so
          // that retention still knows which walkthrough it names, so the
          // hiding that used to be a side effect of deleting the row has to be
          // asked for here.
          isNull(reportJobsTable.dismissedAt),
          or(
            inArray(reportJobsTable.status, ["queued", "running"]),
            and(
              eq(reportJobsTable.status, "failed"),
              gt(
                reportJobsTable.updatedAt,
                new Date(Date.now() - FAILED_VISIBLE_MS),
              ),
            ),
          ),
        ),
      )
      .orderBy(desc(reportJobsTable.createdAt));

    res.json(
      await Promise.all(
        rows.map(async (row) => jobShape(row, await canRetryJob(row.job))),
      ),
    );
  } catch (err) {
    req.log.error({ err }, "Failed to list report jobs");
    res.status(500).json({ error: "Failed to list jobs" });
  }
});

// GET /api/jobs/:jobId — polled by the tab that started the upload.
//
// Separate from the list because this one answers for ANY status, including
// succeeded. The list drops succeeded jobs (the report itself is the result),
// but the client that is watching needs to be told that its own job finished and
// which report to open.
router.get("/:jobId", async (req: Request, res: Response) => {
  const jobId = Number(req.params.jobId);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }

  try {
    const owner = req.user;
    if (!owner) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const [row] = await baseSelect()
      .where(
        and(
          eq(reportJobsTable.id, jobId),
          eq(reportJobsTable.createdBy, owner.id),
          // A dismissed job is gone as far as its owner is concerned, and this
          // route answers for any status, so without this the tab that was
          // polling keeps being answered about a failure the PM has cleared.
          isNull(reportJobsTable.dismissedAt),
        ),
      )
      .limit(1);

    if (!row) {
      // 404 for someone else's job as well as for one that does not exist. The
      // two are indistinguishable on purpose: answering 403 would confirm that a
      // given job id is real.
      res.status(404).json({ error: "Job not found" });
      return;
    }

    res.json(jobShape(row, await canRetryJob(row.job)));
  } catch (err) {
    req.log.error({ err }, "Failed to get report job");
    res.status(500).json({ error: "Failed to get job" });
  }
});

// DELETE /api/jobs/:jobId — clear a failed job off the home page.
//
// Only a failed job, and only your own. Dismissing a queued or running one would
// leave the runner holding a row it is about to write to, and orphan the video
// file it is reading from.
//
// IT STAMPS THE ROW RATHER THAN REMOVING IT, and the walkthrough file is the
// entire reason. This row is the only thing in the product that names
// `video_path`: `failed-video-retention.ts` reads `failed` rows to choose which
// walkthroughs to keep, and `sweepOrphanedVideos` unlinks every file that keep
// set does not name, one hour after its mtime. A refusal is held for seven days
// because a refusal can be wrong, so deleting the row here handed a held
// recording to the sweep within the hour. Clearing a panel is not a judgement
// about the footage.
//
// AND IT NULLS THE IDEMPOTENCY KEY, which deleting the row used to do for free.
// `report_jobs_owner_idempotency_key` is what turns a resend into a conflict
// rather than a second report into the general contractor's Dropbox, and
// `upload-failure-panel.tsx` is written against dismissal being one of the
// three things that frees it. Postgres treats NULLs as distinct, so nulling the
// key releases the pair exactly as removing the row did.
//
// `dismissed_at IS NULL` is in the predicate so a second press answers 404 the
// way a second delete did, rather than restamping a row that is already gone
// from the PM's view.
router.delete("/:jobId", async (req: Request, res: Response) => {
  const jobId = Number(req.params.jobId);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }

  try {
    const owner = req.user;
    if (!owner) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const dismissed = await db
      .update(reportJobsTable)
      // THESE TWO COLUMNS AND NOTHING ELSE. In particular NOT `updated_at`,
      // which every other UPDATE in this repository carries by convention and
      // which would be wrong here in two directions at once: retention reads
      // `updated_at` as the FAILURE time, so stamping it restarts the seven day
      // hold this change exists to preserve, and it also reranks the row to the
      // top of the eviction order, so a walkthrough nobody can act on would
      // start evicting ones somebody can. A dismissal is not a failure and does
      // not re-date one.
      .set({ dismissedAt: new Date(), idempotencyKey: null })
      .where(
        and(
          eq(reportJobsTable.id, jobId),
          eq(reportJobsTable.createdBy, owner.id),
          eq(reportJobsTable.status, "failed"),
          isNull(reportJobsTable.dismissedAt),
        ),
      )
      .returning({ id: reportJobsTable.id });

    if (dismissed.length === 0) {
      res.status(404).json({ error: "Job not found" });
      return;
    }

    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Failed to dismiss report job");
    res.status(500).json({ error: "Failed to delete job" });
  }
});

/**
 * The failed row went away between the select and the delete.
 *
 * A SENTINEL THROWN, never a refusal returned, and this is the trap the class
 * exists to make impossible to forget. A drizzle transaction callback COMMITS
 * when it returns and rolls back only when it throws, so returning a 404 from
 * inside would commit the replacement row it was refusing, leaving two jobs
 * over one walkthrough. Mapped to the response outside the transaction.
 */
class RetryRaceLost extends Error {}

// POST /api/jobs/:jobId/retry — run a failed job again over the same upload.
//
// THE ORDER OF THE FOUR STEPS IS THE WHOLE DESIGN. Read them before changing
// any of them, because each one is load-bearing against a different writer.
//
// IT DELIBERATELY DOES NOT REFUSE A WALKTHROUGH THE PROVIDER REFUSED, even
// though `can_retry` now answers false for one. A current bundle cannot reach
// this path, since it renders no control and a terminal row cannot change
// under it; the only caller left is a bundle cached before the deploy, and
// this route's 409 is rendered by exactly one fixed pair of sentences saying
// the video is no longer stored, so the refusal would buy a new false
// explanation in the only window it can fire. Without it that press behaves as
// it did before this field existed. It does not preserve the runner's
// sentence: a successful retry replaces the row and the new one carries no
// error, which is what a retry has always meant here.
//
// THE WINDOW IS A WEEK WIDE FOR A REFUSAL NOW, and the paragraph above was
// written when it was not. It used to close on its own: the terminal write ran
// retention inline, the file went in that step, and this route's own read then
// found nothing to run over and answered the 409 it always did. Retention
// holds a refusal for `REFUSED_WALKTHROUGH_HOLD_MS` instead, inside a byte
// budget of its own, so while that budget is keeping the file the press finds
// it, runs the same bytes past the provider, and lands on the same refusal
// rather than on the 409. A disk tight enough to leave the hold nothing to
// spend purges the refusal in its terminal pass as before, and this route
// answers the 409 straight away. Nothing is lost either way and the current
// bundle still renders no control, so it costs one run; refusing it here needs
// a sentence of its own, since the 409's fixed pair says the video is no
// longer stored, which is exactly what it no longer is.
router.post("/:jobId/retry", async (req: Request, res: Response) => {
  const jobId = Number(req.params.jobId);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }

  const owner = req.user;
  if (!owner) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  // ONE. Read, and write nothing. A miss here is the only 404 this operation
  // can answer without having touched anything.
  let existing: Awaited<ReturnType<typeof baseSelect>>[number] | undefined;
  try {
    [existing] = await baseSelect()
      .where(
        and(
          eq(reportJobsTable.id, jobId),
          eq(reportJobsTable.createdBy, owner.id),
          eq(reportJobsTable.status, "failed"),
          isNull(reportJobsTable.dismissedAt),
        ),
      )
      .limit(1);
  } catch (err) {
    req.log.error({ err, jobId }, "Failed to read a job for retry");
    res.status(500).json({ error: "Failed to retry job" });
    return;
  }

  if (!existing) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  // TWO. THE FENCE. A hard link, and then a fresh mtime, and BOTH halves are
  // load-bearing. A first version had only the link and did not fence anything.
  //
  // A stat would prove only that the file existed at this instant. The video
  // sweep takes its keep set and then unlinks in a separate step, so a pass
  // that snapshotted before this request can unlink AFTER any check we make.
  // A second link to the same inode survives the OLD path being unlinked, by
  // this process or by an older image still serving during a deploy.
  //
  // It does not, on its own, survive the NEW path being unlinked, and that is
  // the hole the mtime closes. The sweep enumerates the directory, so the new
  // name is a candidate the moment it exists; it is in neither keep set until
  // the transaction below commits; and a hard link INHERITS the inode's mtime,
  // which is upload time and therefore already past the sweep's grace. So the
  // sweep would enumerate a brand new link and delete it as an hour-old orphan.
  // Stamping it now puts it back inside the grace, which is exactly the
  // protection that grace exists to give a file that has just appeared.
  //
  // Touching the inode also refreshes the OLD path's mtime, which is harmless
  // in the only direction it can move: a file the sweep will now leave alone
  // for an hour is a file we are about to make a row point at.
  //
  // ENOENT is the honest answer to "is the walkthrough still there", with
  // nothing written, rather than a repair after a commit.
  //
  // The new name is a bare uuid, matching what multer writes: nothing derives
  // anything from a video's filename (the analysis reads original_filename),
  // and a directory of one shape is easier to reason about than two.
  // CONTAINMENT ON THE VALUE READ FROM THE COLUMN, before anything touches it.
  //
  // `video_path` is unrestricted text with no constraint and no unique index.
  // Everything that writes it today is multer or this route, so there is no
  // live path to abuse, and that is exactly why the guard is cheap now and
  // expensive later: without it, any future writer of that column (a restore, a
  // support script, a migration respelling DATA_DIR) turns a Retry press into a
  // hard link to an arbitrary readable file, which the pipeline then sends to
  // Gemini and renders into a PDF delivered to the client's Dropbox, plus an
  // unlink of that arbitrary path after the commit.
  //
  // `failed-video-retention.ts` asks this same question about this same column
  // eight lines of its own. The route making the opposite choice was an
  // inconsistency with nothing behind it.
  const contained = await containedIn(VIDEOS_DIR, existing.job.videoPath);
  if (contained.kind !== "inside") {
    req.log.error(
      { jobId, containment: contained.kind },
      "refusing to retry a job whose walkthrough is not in the video directory",
    );
    res.status(409).json({
      error:
        "That walkthrough is no longer stored, so it cannot be processed again. Please upload the video again.",
    });
    return;
  }

  const retryVideoPath = path.join(VIDEOS_DIR, randomUUID());
  try {
    // THE STAMP GOES ON THE SOURCE, BEFORE THE LINK, and the order is the fix
    // rather than a tidy-up. Stamping the new name afterwards leaves a window
    // between the two calls where the link EXISTS carrying the inode's old
    // mtime, which is upload time and hours past the sweep's grace. The sweep's
    // readdir, stat and unlink are one synchronous block, so a tick landing in
    // that window runs to completion inside it: it enumerates a name that is in
    // no keep set yet, finds it an hour old, and deletes it. The route then
    // unlinks the old name after its commit, and BOTH links are gone. The
    // project manager pressed Retry, read "Processing again", and the product
    // destroyed their walkthrough.
    //
    // mtime belongs to the inode, so stamping the source first means the link
    // is born fresh and there is no window at all.
    const now = new Date();
    await fs.utimes(existing.job.videoPath, now, now);
    await fs.link(existing.job.videoPath, retryVideoPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      res.status(409).json({
        error:
          "That walkthrough is no longer stored, so it cannot be processed again. Please upload the video again.",
      });
      return;
    }
    // Everything else is a 500 and the log names it. `can_retry` answered a
    // question about existence and cannot promise a link will succeed: ENOSPC,
    // EPERM on a filesystem without hard links, and EXDEV on a path from
    // before this directory existed all land here. A directory entry is also
    // not free, which matters in precisely the ENOSPC case, so this is not the
    // costs-nothing operation an earlier version of this comment claimed.
    req.log.error(
      { err, jobId, videoPath: existing.job.videoPath },
      "Failed to claim a walkthrough for retry",
    );
    res.status(500).json({ error: "Failed to retry job" });
    return;
  }

  // THREE. One transaction: lock, insert, delete.
  let created: typeof reportJobsTable.$inferSelect | undefined;
  try {
    created = await db.transaction(async (tx) => {
      // FOR UPDATE, and it is not decoration. This is READ COMMITTED, so every
      // statement takes a fresh snapshot: without the lock two presses both see
      // the failed row, both insert a replacement, and only one delete matches.
      // That leaves two queued jobs over one walkthrough, and the first run to
      // finish deletes the file under the second. The lock makes the second
      // request wait and then find nothing, which is the 404 it deserves.
      //
      // It is also what serialises this against a concurrent dismiss and
      // against a project delete. The project delete removes failed rows; a
      // dismiss now stamps `dismissed_at` instead, which is why the predicate
      // below carries it. WITHOUT IT HERE the dismissal is invisible to the
      // half of this route that decides: a dismiss committing between the
      // unlocked read above and this one would let the retry insert a
      // replacement over a walkthrough the PM has just cleared, and then the
      // delete below would take the dismissed row and its hold record with it.
      const [locked] = await tx
        .select({ id: reportJobsTable.id })
        .from(reportJobsTable)
        .where(
          and(
            eq(reportJobsTable.id, jobId),
            eq(reportJobsTable.createdBy, owner.id),
            eq(reportJobsTable.status, "failed"),
            isNull(reportJobsTable.dismissedAt),
          ),
        )
        .limit(1)
        .for("update");
      if (!locked) throw new RetryRaceLost("the failed job is gone");

      // A NEW ROW, not the old one reopened, and the reason is the runner's
      // fencing token. Every writer in `job-runner.ts` is guarded on
      // (id, attempts), so lowering `attempts` on a live row hands a still
      // running abandoned attempt a token it can match again, and it could then
      // write a stage or a terminal state over a run it has nothing to do with.
      // A new id leaves that fence intact by construction.
      //
      // ONE RUN, not a fresh budget of four. `attempts` starts one below the
      // cap, so the claim spends the last one and no automatic retry follows. A
      // person pressing this is evidence to try once more; replaying a whole
      // incident's budget would cost up to four analyses and about forty
      // minutes of a worker that processes one report at a time, which is time
      // taken from every other project manager's upload.
      const [inserted] = await tx
        .insert(reportJobsTable)
        .values({
          status: "queued",
          attempts: MAX_REPORT_JOB_ATTEMPTS - 1,
          projectId: existing.job.projectId,
          newProjectName: existing.job.newProjectName,
          videoPath: retryVideoPath,
          originalFilename: existing.job.originalFilename,
          mimeType: existing.job.mimeType,
          createdBy: existing.job.createdBy,
        })
        .returning();

      // RETURNING, because a delete that matches nothing succeeds silently and
      // this one has already written. Under the lock above it cannot miss; the
      // check is here because a future edit that drops the lock would otherwise
      // fail by leaving two rows rather than by failing.
      const removed = await tx
        .delete(reportJobsTable)
        .where(eq(reportJobsTable.id, jobId))
        .returning({ id: reportJobsTable.id });
      if (removed.length !== 1) throw new RetryRaceLost("the failed job moved");

      return inserted;
    });
  } catch (err) {
    // THE LINK IS ONLY REMOVED ON A REFUSAL WE THREW OURSELVES, and the
    // asymmetry is the point rather than caution.
    //
    // `RetryRaceLost` comes from inside the callback, so the transaction
    // definitely rolled back and the link definitely has no row. Anything else
    // is an UNKNOWN outcome: a commit can fail after Postgres applied it, so
    // the replacement row may exist and may already name this file. Unlinking
    // there deletes the walkthrough of a job that is about to be claimed, and
    // the run fails on ENOENT having spent its one attempt.
    //
    // Leaving it on the unknown path costs one file until the orphan sweep,
    // which is exactly the population that sweep exists for. A leaked file for
    // an hour against a destroyed upload is not a close trade.
    if (err instanceof RetryRaceLost) {
      await fs.unlink(retryVideoPath).catch(() => {});
      res.status(404).json({ error: "Job not found" });
      return;
    }

    // Kick anyway, for the same unknown outcome. Against a real rollback that
    // costs one query which finds nothing; against a commit that landed,
    // skipping it would leave the retry sitting until an unrelated upload or a
    // restart. The client is told to refetch by the 500 itself, because the
    // panel invalidates on error as well as on success.
    kickJobRunner();
    req.log.error({ err, jobId }, "Failed to retry report job");
    res.status(500).json({ error: "Failed to retry job" });
    return;
  }

  // FOUR. Only after the commit. Kicking earlier would race a drain against a
  // row that is not there yet, which is the lost wakeup the runner's own
  // `wakeRequested` flag exists to describe.
  kickJobRunner();

  // AND THE OLD PATH GOES, because nothing points at it any more and leaving it
  // is not free. The bytes survive under the new link; what the old name costs
  // while it lingers is the retention budget's accounting, which stats a path
  // per failed row and would count one inode twice across a retry, and reports
  // bytes freed that another link still holds.
  //
  // After the commit and best effort, in that order and for that reason: before
  // it, a rollback would leave a failed row pointing at a file this request
  // deleted, and a failure to unlink here is a plain orphan, which is what the
  // sweep reclaims.
  await fs.unlink(existing.job.videoPath).catch((err) => {
    req.log.warn(
      { err, jobId, videoPath: existing.job.videoPath },
      "could not remove the retried job's old walkthrough link",
    );
  });

  // The project cannot have changed: the new row copies project_id and
  // new_project_name, so the name resolved for the old row is still the right
  // one and a second join would only be another chance to read a moved row.
  //
  // `can_retry` is false here and that is correct rather than a shortcut: the
  // row is `queued`, and a queued job has a run coming.
  res.json(
    jobShape({ job: created, projectName: existing.projectName }, false),
  );
});

export default router;
