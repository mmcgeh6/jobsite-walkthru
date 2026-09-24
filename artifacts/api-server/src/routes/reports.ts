import { Router, Request, Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import type { FileHandle } from "fs/promises";
import { randomBytes } from "crypto";
import { db } from "@workspace/db";
import {
  reportsTable,
  findingsTable,
  findingFrameCandidatesTable,
  usersTable,
  projectsTable,
  reportJobsTable,
  reportDropboxSyncsTable,
  reportAbandonedDeliveriesTable,
  MAX_PERMANENT_SYNC_FAILURES,
} from "@workspace/db";
import {
  eq,
  desc,
  asc,
  count,
  inArray,
  and,
  or,
  ilike,
  isNull,
  isNotNull,
  sql,
} from "drizzle-orm";
import {
  ListReportsQueryParams,
  PatchReportBody,
  PatchFindingBody,
  DeleteFindingBody,
  DeleteReportBody,
  ProofreadTextBody,
  ProofreadTextResponse,
  ChooseFindingFrameBody,
  RotateFindingScreenshotBody,
  MoveReportToProjectBody,
} from "@workspace/api-zod";
import {
  validateQuery,
  readValidatedQuery,
} from "../middlewares/validate-query";
import {
  markWalkthroughBody,
  reportWalkthroughBodyReceived,
} from "../middlewares/walkthrough-body";
import { alias } from "drizzle-orm/pg-core";
import { validateBody, readValidatedBody } from "../middlewares/validate-body";
import { pdfDownloadFilename } from "../lib/report-filenames";
import { parsePathId } from "../lib/route-params";
import { MAX_PROJECT_NAME_LENGTH } from "../lib/project-name";
import { isValidIdempotencyKey } from "../lib/idempotency-key";
import { DB_NOW_NAIVE } from "@workspace/db/schema";
import {
  isAcceptableVideoUpload,
  MAX_WALKTHROUGH_BYTES,
} from "@workspace/video-upload";
import {
  canRequestDropboxPush,
  deriveDropboxSyncStatus,
  dropboxSyncResponse,
  pushUnavailableReason,
} from "../lib/dropbox-sync-state";
import {
  activeDropboxSyncEpoch,
  isDropboxDeliveryRunning,
  activeDropboxFolderLink,
  DropboxFolderMissingError,
  DropboxSyncError,
  activeDropboxLeaseSeconds,
} from "../lib/dropbox-sync-runner";
import { folderLinkResolver } from "../lib/dropbox-folder-link";
import {
  requestDeadline,
  classifyDeadlineFailure,
} from "../lib/request-deadline";

import { resolveOwnedScreenshotPath } from "../lib/screenshots";
import { timestampToSeconds } from "../lib/frame-extractor";
import {
  listCandidates,
  chooseCandidate,
  restoreOriginal,
  copyFrameExclusive,
  discardFrame,
  refusalFromRollback,
} from "../lib/frame-candidates";
import { openRegularFile } from "../lib/open-regular-file";
import { SERVABLE_SCREENSHOT_FILENAME } from "../lib/servable-screenshot";
import {
  isRotation,
  rotateScreenshot,
  rotateRefusalFromRollback,
} from "../lib/screenshot-rotation";
import { removeStripDirectory } from "../lib/frame-strip-retention";
import {
  describeFrameAvailability,
  toWireFrameAvailability,
} from "../lib/frame-availability";
import { ensureFreshPdf } from "../lib/ensure-fresh-pdf";
import { sweepReportArtifacts, containedIn } from "../lib/report-artifacts";
import { kickJobRunner } from "../lib/job-runner";
import {
  VIDEOS_DIR,
  PHOTO_STAGING_DIR,
  SCREENSHOTS_DIR,
  manualPhotoDir,
} from "../lib/storage-paths";
import {
  normalizePhoto,
  photoRejectionMessage,
  MAX_PHOTO_BYTES,
} from "../lib/photo-normalizer";
import { proofreadText, PROOFREAD_TIMEOUT_MS } from "../lib/proofread";
import { calendarDayAt } from "../lib/report-dates";
import * as Sentry from "@sentry/node";
import { overProofreadBudget } from "../lib/proofread-throttle";
import { CreateFindingMultipartBody } from "../lib/finding-create-input";
import { orderFindingsForDisplay } from "../lib/finding-order";

/**
 * How long the folder-link route waits on Dropbox before giving up.
 *
 * A person is watching this one, unlike the sweeper's own deadline, so it is far
 * shorter than the upload budget. Long enough for a token refresh plus two RPC
 * calls on a bad day, short enough that a hung Dropbox does not hold a phone's
 * request open.
 *
 * MUST STAY BELOW `DEFAULT_FILL_TIMEOUT_MS` in `dropbox-folder-link.ts`, and
 * `dropbox-folder-link.test.ts` asserts the ordering rather than trusting this
 * sentence. The resolver refuses to let a late caller join a fill with little
 * life left, so that it never inherits a deadline that was not its own; raise
 * this budget above the fill's and every request fails at the fill timeout
 * instead, which is that same bug reintroduced from the other end.
 *
 * Exported so a test can assert it is a real budget. `12_000` becoming `1` 502s
 * every folder-link request in production and left the route tests green.
 */
export const FOLDER_LINK_DEADLINE_MS = 12_000;
const router = Router();

/**
 * Make a user's search text safe to drop inside a LIKE/ILIKE pattern.
 *
 * Order is load-bearing. Postgres treats backslash as the default LIKE escape
 * character, so the backslash has to be doubled FIRST. Escaping the wildcards
 * first would then escape the backslashes this function just added, and a name
 * containing one would match the wrong rows.
 *
 * Without this, a PM searching for a name containing "%" matches every report,
 * which reads as the filter being broken rather than as the search being
 * interpreted.
 */
function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

// `@types/multer` does not declare fieldArrayIndexLimit, and its `limits` is an
// inline type that declaration merging cannot extend, hence the intersection.
type UploadLimits = NonNullable<multer.Options["limits"]> & {
  fieldArrayIndexLimit: number;
};

export const WALKTHROUGH_UPLOAD_LIMITS: UploadLimits = {
  fileSize: MAX_WALKTHROUGH_BYTES,
  // busboy defaults fieldSize to 1MB, which would let a text field carry a
  // megabyte of jobsite name. The route rejects anything over
  // MAX_PROJECT_NAME_LENGTH anyway; this stops the bytes being buffered at all.
  fieldSize: 4096,
  // No form here sends a bracketed field name, so any index above zero is
  // refused before it can allocate. A multi-photo form would need this raised.
  fieldArrayIndexLimit: 0,
  // busboy puts no cap on how many fields a request carries, and each one is
  // held in req.body, so without this a request could stream small fields into
  // memory until the request timeout. The form sends three.
  fields: 16,
};

export const PHOTO_UPLOAD_LIMITS: UploadLimits = {
  fileSize: MAX_PHOTO_BYTES,
  // Well above the 5000-character description the spec allows, since a
  // character can be four bytes, and still far below anything that would let
  // a text field carry a payload. busboy's own default is 1MB.
  fieldSize: 32 * 1024,
  // Same reasons as the walkthrough upload above; the form sends six fields.
  fieldArrayIndexLimit: 0,
  fields: 16,
};

const upload = multer({
  // The mounted disk, not os.tmpdir(). The job that consumes this file now
  // outlives the request that uploaded it, so the video has to survive a restart
  // to be retried. Writing it here to begin with also avoids moving it
  // afterwards, which would fail with EXDEV: on Render the OS temp directory and
  // the mounted disk are different filesystems.
  dest: VIDEOS_DIR,
  limits: WALKTHROUGH_UPLOAD_LIMITS,
  // The same verdict the front end reaches, from the same module, because the
  // two used to read `startsWith("video/")` separately and a phone that labels
  // nothing had to get past both. Relaxing one alone is the slow failure: half a
  // gigabyte crosses site cellular before the other end refuses it.
  //
  // The message string is NOT free to change. `error-handler.ts` matches it
  // exactly to answer 400 and to keep Sentry from alerting on a PM's everyday
  // mistake; a different string falls through to a generic 500.
  //
  // multer runs this before storage._handleFile, so a refused file still never
  // reaches the disk. `file.originalname` cannot be empty here, and MULTER is
  // what guarantees it: make-middleware drops a part with no filename before
  // this runs. busboy would emit one, so a multer bump is the thing to watch.
  // busboy does apply basename(), which is what rules out traversal.
  fileFilter: (_req, file, cb) => {
    if (
      isAcceptableVideoUpload({
        filename: file.originalname,
        mimeType: file.mimetype,
      })
    ) {
      cb(null, true);
    } else {
      cb(new Error("Only video files are accepted"));
    }
  },
});

/**
 * A second multer, for a manually uploaded photo. Not a reuse of `upload`.
 *
 * Every one of its three settings differs, and each difference matters: it lands
 * in the staging directory rather than beside the walkthrough videos, it caps at
 * megabytes rather than half a gigabyte, and it does NOT filter on the declared
 * MIME type.
 *
 * That last one is deliberate and is the opposite of the video filter above.
 * Two reasons. iOS supplies `application/octet-stream` for a camera-roll pick
 * often enough that filtering here would reject real photos from the exact
 * device this product is built for. And the check that actually protects the
 * PDF renderer has to read the bytes, not the header, so a MIME filter here
 * would be a second, weaker gate that could disagree with the real one. The
 * bytes are identified in photo-normalizer.ts, which is also what pdfkit does.
 *
 * The cost of having no filter is that a 25MB non-image reaches the disk before
 * being rejected. It is deleted on that path like every other rejection, and
 * the size cap is what bounds the damage.
 */
const photoUpload = multer({
  dest: PHOTO_STAGING_DIR,
  limits: PHOTO_UPLOAD_LIMITS,
});

// GET /api/reports/stats
router.get("/stats", async (req: Request, res: Response) => {
  try {
    const [totals] = await db.select({ total: count() }).from(reportsTable);

    const statusCounts = await db
      .select({ status: reportsTable.overallStatus, cnt: count() })
      .from(reportsTable)
      .groupBy(reportsTable.overallStatus);

    const findingCount = await db
      .select({ total: count() })
      .from(findingsTable);

    // Counters start at zero so a status with no rows reports 0 rather than
    // being absent from the response. Rows carrying a status outside the three
    // agreed values are counted in none of them, which is deliberate: the totals
    // above stay authoritative, and a stale value shows up as a gap rather than
    // being silently folded into a bucket it does not belong to.
    const stats: Record<string, number> = {
      not_ready_count: 0,
      partially_ready_count: 0,
      complete_count: 0,
    };
    for (const row of statusCounts) {
      if (row.status === "NOT READY") stats.not_ready_count = Number(row.cnt);
      else if (row.status === "PARTIALLY READY")
        stats.partially_ready_count = Number(row.cnt);
      else if (row.status === "COMPLETE")
        stats.complete_count = Number(row.cnt);
    }

    res.json({
      total_reports: Number(totals.total),
      not_ready_count: stats.not_ready_count,
      partially_ready_count: stats.partially_ready_count,
      complete_count: stats.complete_count,
      total_findings: Number(findingCount[0].total),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get stats");
    res.status(500).json({ error: "Failed to get stats" });
  }
});

// GET /api/reports/owners
//
// Registered here, above "/:reportId", for the same reason "/stats" is: Express
// matches in registration order, and a route added below the parameterised one
// would be read as a report whose id is the word "owners".
//
// This exists because the option list for the owner filter cannot be derived on
// the client. The reports list is itself filtered, so deriving from it would
// shrink the options to whatever is currently selected and leave no way back.
router.get("/owners", async (req: Request, res: Response) => {
  try {
    // innerJoin here, and that is deliberately the OPPOSITE of the list route
    // above. This builds a list of people, and a report with no owner has no
    // person to contribute; its existence is carried by has_unowned instead.
    // Copying the list route's leftJoin reasoning into this query would produce
    // a phantom entry with a null id.
    const owners = await db
      .selectDistinct({ id: usersTable.id, name: usersTable.name })
      .from(reportsTable)
      .innerJoin(usersTable, eq(reportsTable.createdBy, usersTable.id))
      // Ties break on id, for the same reason the list route's ordering does.
      // Name is explicitly not unique (the spec says so on ReportOwner), so two
      // PMs sharing a display name would otherwise swap places between
      // identical requests and the dropdown would reshuffle under the finger.
      .orderBy(asc(usersTable.name), asc(usersTable.id));

    // A separate statement rather than a clever single one. has_unowned is a
    // property of the reports table, not of the owner list, and folding it into
    // the join above would mean reasoning about what DISTINCT does to it.
    const [unowned] = await db
      .select({ id: reportsTable.id })
      .from(reportsTable)
      .where(isNull(reportsTable.createdBy))
      .limit(1);

    res.json({ owners, has_unowned: unowned !== undefined });
  } catch (err) {
    req.log.error({ err }, "Failed to list report owners");
    res.status(500).json({ error: "Failed to list report owners" });
  }
});

// GET /api/reports
router.get(
  "/",
  validateQuery(ListReportsQueryParams, {
    // Both coerce to numbers, so both need the canonical-spelling check. See
    // ValidateQueryOptions: without it ?project_id=0x10 quietly becomes 16.
    integerParams: ["project_id", "owner"],
  }),
  async (req: Request, res: Response) => {
    try {
      const { project_id, search, owner, sort } = readValidatedQuery(
        req,
        ListReportsQueryParams,
      );

      // Collected then spread. `and` is variadic, so passing the array itself is
      // a live trap, and drizzle drops `undefined` entries (only undefined, never
      // null or false), which is what lets an absent filter cost nothing here.
      const filters = [
        project_id === undefined
          ? undefined
          : eq(reportsTable.projectId, project_id),
        search === undefined || search === ""
          ? undefined
          : ilike(projectsTable.name, `%${escapeLikePattern(search)}%`),
        // Three cases, one parameter, and the null case is a real selection
        // rather than an absence: most reports in production have no owner.
        owner === undefined
          ? undefined
          : owner === "none"
            ? isNull(reportsTable.createdBy)
            : eq(reportsTable.createdBy, owner),
      ];

      // Ties break on id. Without it two reports written in the same second have
      // no defined order, which makes the list shuffle between identical requests
      // and makes any test asserting order flaky for reasons that look like a bug
      // somewhere else.
      const direction = sort === "oldest" ? asc : desc;
      const ordering = [
        direction(reportsTable.createdAt),
        direction(reportsTable.id),
      ];

      // leftJoin, not innerJoin: created_by is null for every report generated
      // before ownership existed, and an inner join would silently drop them from
      // the list. The owner's name is joined rather than denormalised so renaming a
      // user does not leave stale names on old reports.
      // innerJoin on projects, and this is deliberately the OPPOSITE of the users
      // join above it. project_id is NOT NULL behind a foreign key, so a matching
      // project always exists and the inner join states that invariant. created_by
      // is nullable, so its join must stay left or every unowned report silently
      // vanishes from the list.
      //
      // Filtering must not change either join. Narrowing by owner uses a WHERE on
      // reports.created_by, never a switch to innerJoin on users, which would drop
      // the unowned rows from every unfiltered request as a side effect.
      const rows = await db
        .select({
          report: reportsTable,
          ownerName: usersTable.name,
          projectName: projectsTable.name,
        })
        .from(reportsTable)
        .leftJoin(usersTable, eq(reportsTable.createdBy, usersTable.id))
        .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
        .where(and(...filters))
        .orderBy(...ordering);

      const reportIds = rows.map((r) => r.report.id);
      let findingCounts: Record<number, number> = {};

      if (reportIds.length > 0) {
        const counts = await db
          .select({ reportId: findingsTable.reportId, cnt: count() })
          .from(findingsTable)
          .where(inArray(findingsTable.reportId, reportIds))
          .groupBy(findingsTable.reportId);
        for (const row of counts) {
          findingCounts[row.reportId] = Number(row.cnt);
        }
      }

      const summaries = rows.map(({ report: r, ownerName, projectName }) => ({
        id: r.id,
        project_id: r.projectId,
        project_name: projectName,
        overall_status: r.overallStatus,
        findings_count: findingCounts[r.id] ?? 0,
        created_at: r.createdAt.toISOString(),
        // Unconditional, matching the detail route; see buildReportResponse.
        pdf_url: `/api/reports/${r.id}/pdf`,
        created_by: r.createdBy,
        created_by_name: ownerName,
      }));

      res.json(summaries);
    } catch (err) {
      req.log.error({ err }, "Failed to list reports");
      res.status(500).json({ error: "Failed to list reports" });
    }
  },
);

// POST /api/reports/generate
router.post(
  "/generate",
  // The pair around multer is the walkthrough body count: the mark must be
  // the last thing before the body is read and the receipt the first thing
  // after it is stored. See walkthrough-body.ts for why the order is fixed.
  markWalkthroughBody,
  upload.single("video"),
  reportWalkthroughBodyReceived,
  async (req: Request, res: Response) => {
    const videoFile = req.file;
    if (!videoFile) {
      res.status(400).json({ error: "No video file uploaded" });
      return;
    }

    const tempVideoPath = videoFile.path;
    // multer has ALREADY written the upload to the mounted disk by the time this
    // handler runs, up to the 500MB limit. Every REJECTION from here on must
    // delete it: an authenticated PM retrying a rejected 500MB upload a few times
    // fills the disk. Reported by three independent reviewers on the projects PR.
    //
    // The success path deliberately does NOT delete it. Once the job row is
    // committed the file belongs to that job, which may still need it after a
    // restart, and the runner removes it when the job reaches a terminal state.
    const discardUpload = () => {
      try {
        fs.unlinkSync(tempVideoPath);
      } catch {
        // ignore
      }
    };
    const reject = (status: number, error: string) => {
      discardUpload();
      res.status(status).json({ error });
    };

    // Exactly one of project_id / new_project_name. Validated here, before
    // anything expensive happens: rejecting after analyzeVideo would burn Gemini
    // quota and several minutes of a PM's time on a request that was never going
    // to be storable. project_id is NOT NULL in the database, so getting this
    // wrong is a constraint violation, which surfaces to the client as the
    // contract's generic 500 and tells them nothing.
    //
    // Read as unknown, not as string. multer turns a REPEATED multipart field
    // into an array, so `req.body.new_project_name` is only a string when the
    // client sends the field once. Trusting the type annotation here made
    // `.trim()` throw on a duplicated field, which failed the request before the
    // cleanup path existed and leaked the upload with it.
    const readField = (value: unknown): string | undefined =>
      typeof value === "string" ? value : undefined;
    const rawProjectId = readField(req.body.project_id);
    const rawNewProjectName = readField(req.body.new_project_name);
    const rawIdempotencyKey = readField(req.body.idempotency_key);

    if (
      (req.body.project_id !== undefined && rawProjectId === undefined) ||
      (req.body.new_project_name !== undefined &&
        rawNewProjectName === undefined) ||
      (req.body.idempotency_key !== undefined &&
        rawIdempotencyKey === undefined)
    ) {
      reject(
        400,
        "Something went wrong sending this walkthrough. Remove the video and choose it again.",
      );
      return;
    }

    // Written as a sentence a project manager can act on, because it is one:
    // `upload-failure-panel.tsx` renders `{failure.message}` verbatim, so every
    // string this route refuses with is read off a phone on a jobsite in
    // daylight. The old wording named two form fields.
    //
    // The three ways to arrive here are a repeated multipart field and a key
    // that is empty, too long, or carries a character the column will not hold.
    // A PM can do nothing different about any of them, so they say the same
    // thing rather than three things that all mean "start over".
    const idempotencyKey = rawIdempotencyKey ?? null;
    if (idempotencyKey !== null && !isValidIdempotencyKey(idempotencyKey)) {
      reject(
        400,
        "Something went wrong sending this walkthrough. Remove the video and choose it again.",
      );
      return;
    }

    const newProjectName = (rawNewProjectName ?? "").trim();
    const hasProjectId = rawProjectId !== undefined && rawProjectId !== "";

    if (hasProjectId === newProjectName.length > 0) {
      reject(
        400,
        "Provide exactly one of project_id or new_project_name to attach this report to a project",
      );
      return;
    }

    // Bounded because the name becomes a filename. report-filenames.ts slugifies
    // it into `report-<id>-<slug>-site-readiness.pdf`, and a slug past ~225
    // characters blows the 255-byte filename limit. That failure lands AFTER the
    // report row is committed, so the report exists with no PDF and every future
    // report against the same project fails identically, with no way to rename or
    // delete the project through the app.
    if (newProjectName.length > MAX_PROJECT_NAME_LENGTH) {
      reject(
        400,
        `Project name must be ${MAX_PROJECT_NAME_LENGTH} characters or fewer`,
      );
      return;
    }

    let existingProjectId: number | null = null;
    if (hasProjectId) {
      const parsed = Number(rawProjectId);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        reject(400, "project_id must be a positive integer");
        return;
      }
      // Checked up front for the same reason as above. Without this, an id for a
      // deleted or mistyped project only fails at INSERT time, minutes later,
      // after the video has been analysed and the frames extracted.
      //
      // Wrapped because it is the one await before the try below; an unhandled
      // rejection here would skip the cleanup and leak the upload.
      let existing: { id: number } | undefined;
      try {
        [existing] = await db
          .select({ id: projectsTable.id })
          .from(projectsTable)
          .where(eq(projectsTable.id, parsed));
      } catch (err) {
        req.log.error({ err }, "Failed to look up the report's project");
        reject(500, "Failed to generate report");
        return;
      }
      if (!existing) {
        reject(400, "Project not found");
        return;
      }
      existingProjectId = existing.id;
    }

    // requireAuth guards this router (routes/index.ts), so in production this is
    // always set. It stays optional because the type says so and because the
    // extraction test mounts the router bare; falling back to null records an
    // unowned report rather than throwing on a request that otherwise succeeded.
    //
    // The error log is the point. Without it, remounting this router outside the
    // gate would keep returning 200 and quietly write unowned rows, and the only
    // trace would be in the data months later when "my reports" comes up empty.
    // This makes it show up in Render's logs the first time it happens.
    const owner = req.user ?? null;
    if (!owner) {
      req.log.error(
        "report generation reached without a session; recording an unowned report",
      );
    }
    // Everything above still runs inside the request, because every one of those
    // rejections has to reach the PM as a 400 they can act on. Everything below
    // used to run here too, holding the connection open for 2 to 10 minutes; it
    // now belongs to a job.
    // Named once and used TWICE, by the INSERT below and by the replay's
    // comparison. Two expressions saying the same thing would drift, and the
    // drift is silent in the worst direction: the comparison would decide a
    // replay names the same jobsite when the insert would have recorded a
    // different one.
    const ownerId = owner?.id ?? null;
    const jobProjectId = existingProjectId;
    const jobNewProjectName =
      existingProjectId === null ? newProjectName : null;

    /**
     * Queue this walkthrough, or return nothing because the key is taken.
     *
     * ONE function for what were two identical inserts: the ordinary path, and
     * the re-insert after the conflicting row turned out to have been deleted.
     * Two copies of a statement carrying a conflict target is the shape where a
     * later edit fixes one and leaves the other, and the survivor would be a
     * silent hole in the fence rather than a failure.
     */
    const queueJob = () =>
      db
        .insert(reportJobsTable)
        .values({
          status: "queued",
          // The project is deliberately NOT created here. Resolution stays inside
          // the report transaction, so a job that never succeeds cannot leave a
          // project behind that the PM would be unable to tell from a real one.
          projectId: jobProjectId,
          newProjectName: jobNewProjectName,
          videoPath: tempVideoPath,
          originalFilename: videoFile.originalname,
          mimeType: videoFile.mimetype,
          createdBy: ownerId,
          idempotencyKey,
        })
        // THE FENCE. A resend whose answer was lost conflicts here instead of
        // queueing a second report to the general contractor.
        //
        // AN INDEX RATHER THAN A READ THEN A WRITE, and that is not a style
        // choice: two requests carrying the same key can be in flight at once,
        // and a SELECT followed by an INSERT has a window between them wide
        // enough to create the second job this exists to prevent.
        //
        // Unconditional, including when there is no key. `target` scopes it to
        // this one constraint, so nothing else is swallowed, and a NULL key
        // cannot conflict with anything, so the branch below is unreachable for
        // a keyless request rather than specially guarded.
        .onConflictDoNothing({
          target: [reportJobsTable.createdBy, reportJobsTable.idempotencyKey],
        })
        .returning();

    let job;
    try {
      [job] = await queueJob();
    } catch (err) {
      req.log.error({ err }, "Failed to enqueue report generation");
      reject(500, "Failed to generate report");
      return;
    }

    // Just the two things every exit below needs, because the fresh row and the
    // replayed one are different selects and only these two overlap.
    let accepted = job ? { id: job.id, status: job.status } : null;
    let duplicate = false;

    /**
     * The job this key already names, or null if the row has gone.
     *
     * A function because the conflict can happen TWICE: the row can be deleted
     * between the insert that conflicted and the select that looks for it, and
     * the re-insert can then lose a race to somebody else. Both times the
     * question is the same one.
     */
    const findExistingJob = async () => {
      const [row] = await db
        .select({
          id: reportJobsTable.id,
          status: reportJobsTable.status,
          projectId: reportJobsTable.projectId,
          newProjectName: reportJobsTable.newProjectName,
          originalFilename: reportJobsTable.originalFilename,
          mimeType: reportJobsTable.mimeType,
          // The name the 409 has to print. leftJoin, because the stored job
          // carries EITHER a project id or a name it will create, never both.
          projectName: projectsTable.name,
        })
        .from(reportJobsTable)
        .leftJoin(
          projectsTable,
          eq(reportJobsTable.projectId, projectsTable.id),
        )
        .where(
          and(
            // BOTH PREDICATES, and the owner one is a security boundary rather
            // than a filter: the same key is deliberately legal for two
            // different people, so dropping this would answer one project
            // manager with another's job id, status and jobsite name.
            eq(reportJobsTable.createdBy, ownerId as number),
            eq(reportJobsTable.idempotencyKey, idempotencyKey as string),
          ),
        );
      return row ?? null;
    };

    if (!job) {
      // Zero rows back means the conflict fired, so this walkthrough was
      // already accepted under this key and there is a job for it already.
      duplicate = true;

      // The conflict target is (created_by, idempotency_key) and Postgres
      // treats NULLs as distinct, so arriving here with either one missing
      // would mean the constraint matched a row it cannot possibly identify.
      // That is a broken index rather than a bad request, and inventing a job
      // id would be worse than saying so.
      if (ownerId === null || idempotencyKey === null) {
        req.log.error(
          { jobOwner: ownerId },
          "the idempotency fence fired for a row it cannot identify",
        );
        reject(500, "Failed to generate report");
        return;
      }

      let existingJob;
      try {
        existingJob = await findExistingJob();
      } catch (err) {
        req.log.error({ err }, "Failed to look up an already accepted upload");
        reject(500, "Failed to generate report");
        return;
      }

      // THE ROW CAN BE UNREACHABLE BY THE TIME THIS READS, through three paths,
      // and all three are ordinary rather than exotic: `DELETE /jobs/:id`
      // dismisses a failed row, which nulls the key this reads by, so the row
      // survives and this lookup cannot match it; `POST /jobs/:id/retry`
      // deletes the row it replaces; and deleting a report cascades through
      // `report_jobs.report_id`. The realistic one is a PM tapping Try again
      // while dismissing the failed upload in the Uploads panel.
      //
      // WHY THE SNAPSHOT MATTERS: this route runs at READ COMMITTED, where the
      // SELECT takes a fresh snapshot and therefore sees the row the conflict
      // just waited on. Under `repeatable read`, which `buildReportResponse`
      // uses twenty lines from here, it provably could not, and EVERY replay
      // would land in this branch. Do not tidy these two statements into a
      // shared transaction.
      //
      // Retried rather than refused. A 500 here reaches the client as
      // `refused`, whose only control re-sends the whole 500MB body, so the
      // cheapest recovery for the PM costs another four minutes on a jobsite
      // link. The key is free again by definition, so the insert can now win.
      if (!existingJob) {
        req.log.warn(
          "an accepted upload conflicted and was then gone; inserting again",
        );
        try {
          [job] = await queueJob();
          // Losing THIS race means somebody else's insert won with the same
          // key, so there is a perfectly good job to answer with. Refusing
          // instead would make the PM upload the whole video again purely to
          // be told about a job that already exists.
          if (!job) existingJob = await findExistingJob();
        } catch (err) {
          req.log.error({ err }, "Failed to enqueue report generation");
          reject(500, "Failed to generate report");
          return;
        }
        if (job) {
          duplicate = false;
          accepted = { id: job.id, status: job.status };
        } else if (!existingJob) {
          // Conflicted twice and found nothing twice. Something is deleting
          // rows as fast as they are written; another attempt would race too,
          // and the upload is sitting on the disk while it spins.
          req.log.error(
            "an accepted upload conflicted twice and found nothing",
          );
          reject(500, "Failed to generate report");
          return;
        }
      }

      if (existingJob) {
        // THE KEY IS BOUND TO THE SUBMISSION, not merely to the person. The
        // client mints a new key whenever the file or the jobsite changes, so
        // in the app none of this fires; it is here because the guarantee
        // cannot rest on client code, and a key reused for something else is a
        // client that is wrong rather than a person who is.
        //
        // Returning the earlier job to a request describing a DIFFERENT
        // submission would file this walkthrough against the wrong jobsite, or
        // silently throw away a real second video and attribute the earlier
        // one's report to it. Both are worse than the duplicate this whole card
        // removes, because both are silent.
        const jobsiteDiffers =
          existingJob.projectId !== jobProjectId ||
          existingJob.newProjectName !== jobNewProjectName;
        const videoDiffers =
          existingJob.originalFilename !== videoFile.originalname ||
          existingJob.mimeType !== videoFile.mimetype;

        if (jobsiteDiffers || videoDiffers) {
          // The project can have been deleted since, in which case the leftJoin
          // gives no name and the row's own `new_project_name` is null too.
          // Both null renders "sent to null" without this, which is the failure
          // a template literal makes easy and silent.
          const boundTo = existingJob.projectName ?? existingJob.newProjectName;
          discardUpload();
          res.status(409).json({
            error: jobsiteDiffers
              ? boundTo
                ? `This walkthrough was already sent to ${boundTo}. To send it to a different jobsite, remove the video and choose it again.`
                : "This walkthrough was already sent to a different jobsite. Remove the video and choose it again."
              : "A different walkthrough was already sent under this upload. Remove the video and choose it again.",
          });
          return;
        }

        // Nothing was queued, so nothing owns this second copy of the video.
        discardUpload();
        accepted = { id: existingJob.id, status: existingJob.status };

        // The one line that can ever answer "did this prevent anything".
        // Without it the fence is silent by construction and, six months from
        // now, "was it ever needed" has the same answer as it does today.
        req.log.info(
          { jobId: accepted.id, jobStatus: accepted.status },
          "walkthrough already accepted under this key; no second report queued",
        );
      }
    } else if (idempotencyKey === null) {
      // Says when the field can stop being optional. It is optional only
      // because this API deploys ahead of the static site; without a count of
      // requests still arriving without one, that "temporarily" has no end.
      req.log.info("report generation accepted with no idempotency key");
    }

    // Every branch above either returned or set this, and the compiler cannot
    // see it. A guard rather than a non-null assertion, because the assertion
    // would go on being written after the day a fourth branch stops setting it,
    // and the failure would be a response naming job id `undefined`.
    if (!accepted) {
      req.log.error("report generation reached its response with no job");
      reject(500, "Failed to generate report");
      return;
    }

    // Not "queued" any more on every path, and the distinction is the point of
    // reading this log at all: a replay queued nothing, so counting these as
    // uploads would overcount exactly by the number of duplicates the fence
    // prevented.
    req.log.info(
      {
        jobId: accepted.id,
        duplicate,
        projectId: existingProjectId,
        newProjectName: newProjectName || undefined,
        videoSize: videoFile.size,
        mimeType: videoFile.mimetype,
      },
      duplicate
        ? "Report generation answered from an existing job"
        : "Report generation queued",
    );

    // After the row is committed, never before: a kick that beat the insert would
    // find nothing and the job would sit queued until the next upload happened to
    // wake the runner. Fire and forget on purpose, since the whole point is not
    // to make this response wait for the work.
    //
    // Kicked on a replay too. The job it names may still be queued, in which
    // case this is the same nudge it would have got; if it is running or
    // finished the runner finds nothing to claim and the call costs nothing.
    kickJobRunner();

    // 202, not 200. The report does not exist yet and this is the one response
    // the client cannot treat as a finished report.
    res.status(202).json({
      job_id: accepted.id,
      // The job's REAL state, which on a replay can be running, succeeded or
      // failed. The screen branches on it: a finished job must not be described
      // as still building, and a failed one has to point at Try again rather
      // than at waiting.
      status: accepted.status,
      duplicate,
    });
  },
);

/**
 * Build the Report response body, or null when there is no such report.
 *
 * Shared by getReport and by both PATCH routes, which answer with the report as
 * it now stands. Returning a hand-rolled body from each edit route would work
 * until one of them forgot a field the client needs, and the client would read
 * that as the edit having wiped it.
 */
async function buildReportResponse(reportId: number) {
  // One snapshot across both statements, for the same reason
  // loadReportDocument takes one: a finding PATCH commits its text and the
  // parent's `revision + 1` together, so a read that straddles it returns
  // `revision: N` beside findings from N+1. REPEATABLE READ, not a bare
  // transaction, because Postgres defaults to READ COMMITTED where every
  // statement re-snapshots and the tear survives.
  const row = await db.transaction(
    async (tx) => {
      // Mixed join kinds, same as the list route: leftJoin on users so an
      // unowned report is still readable, innerJoin on projects because
      // project_id is NOT NULL behind a foreign key so a match is guaranteed.
      const [found] = await tx
        .select({
          report: reportsTable,
          ownerName: usersTable.name,
          // A SECOND join to users, aliased, because created_by and updated_by
          // are different people: the PM who filmed the walkthrough and the PM
          // who last corrected what it says. Reusing the same join would make
          // one name stand in for both.
          editorName: editorsTable.name,
          projectName: projectsTable.name,
          // leftJoin, and null is the common case rather than an edge one: the
          // sweeper creates this row the first time it notices a report is
          // behind, so every report that predates the feature, and every one
          // generated while delivery is switched off, has none.
          sync: reportDropboxSyncsTable,
        })
        .from(reportsTable)
        .leftJoin(usersTable, eq(reportsTable.createdBy, usersTable.id))
        .leftJoin(
          reportDropboxSyncsTable,
          eq(reportsTable.id, reportDropboxSyncsTable.reportId),
        )
        // leftJoin, like the owner join and for the same reason: updated_by is
        // null on every report nobody has edited, which is most of them, and an
        // inner join would delete them all from this endpoint.
        .leftJoin(editorsTable, eq(reportsTable.updatedBy, editorsTable.id))
        .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
        .where(eq(reportsTable.id, reportId));

      if (!found) return null;

      const findings = await tx
        .select()
        .from(findingsTable)
        .where(eq(findingsTable.reportId, reportId))
        // The WITHIN-GROUP sequence, not the order the page renders in. Since
        // card 86bb8wwwz findings group by readiness status first, and that
        // ordering lives in orderFindingsForDisplay because the PDF reads
        // findings through a different query (report-document.ts) and the two
        // have to agree. Do not add a status clause here without deleting the
        // one there.
        .orderBy(asc(findingsTable.findingOrder));

      // ONE STATEMENT for every finding's alternate frames, inside the same
      // snapshot. Counting them per finding on the client is eleven requests
      // per report over a jobsite connection, and for every report generated
      // before this feature existed all eleven answer "none". A count that
      // rides in the payload the client already fetches means the surface never
      // asks for something that is not there.
      const frameRows =
        findings.length === 0
          ? []
          : await tx
              .select({
                findingId: findingFrameCandidatesTable.findingId,
                expiresAt: findingFrameCandidatesTable.expiresAt,
                // The tombstone. A reclaimed row is what tells the surface the
                // frames EXISTED and are gone, which is a different sentence to
                // a PM than "this report predates the feature".
                reclaimedAt: findingFrameCandidatesTable.reclaimedAt,
                // Selected BECAUSE the fifth reason is otherwise unreachable in
                // production while its unit test stays green. A choice reclaims
                // every one of the finding's rows, so a payload built without
                // this column reports `expired` for a finding the PM resolved
                // themselves, which is the exact lie `chosen_at` was added to
                // stop. The lie lives here, in the assembly, not in
                // `describeFrameAvailability`, and only a route-level test can
                // see it.
                chosenAt: findingFrameCandidatesTable.chosenAt,
              })
              .from(findingFrameCandidatesTable)
              .where(
                inArray(
                  findingFrameCandidatesTable.findingId,
                  findings.map((f) => f.id),
                ),
              );

      // FILES LEFT IN A FOLDER THIS REPORT HAS LEFT, inside the same snapshot.
      //
      // Read here rather than after the transaction for the reason the sync
      // join carries: the panel shows a delivery state and this list two lines
      // apart, and reading them from two moments lets it say "Dropbox has this
      // version" beside a stale copy that was cleared in between.
      //
      // THE `dropbox_path` TERM IS THE CLEARING RULE, and it is the whole
      // reason nothing writes to this table on the delivery path. A row is
      // abandoned only while no LIVE delivery holds that same path, so a
      // redelivery into a previously stranded path stops the panel naming it
      // without any statement running to say so. It cannot desynchronise, and
      // it makes it physically impossible for this response to name the file
      // that IS the current delivery, which is what stops the panel telling a
      // PM to go and delete the document the contractor is meant to have.
      //
      // COMPARED AGAINST THE PLANNED PATH, NOT ONLY A DELIVERED ONE, and this
      // is the one place two reviewers wanted opposite things, so the reason is
      // written down rather than chosen.
      //
      // `dropbox_path` is frozen when the path is COMPUTED, before the upload,
      // so this exclusion starts applying the moment the sweeper decides to
      // send this report there again, not when it arrives. One reviewer called
      // that a hole: if the upload then fails for good, a stale file sits at
      // that path and is no longer listed.
      //
      // It is not a hole, because that file is not abandoned. It is the OLD
      // CONTENT AT THE REPORT'S CURRENT DESTINATION, which is what
      // `has_stale_copy` and the `retrying`/`failing` states already describe,
      // and the sweeper is going to overwrite it. Listing it here would print
      // "this app cannot remove it, you can" beside the only copy the
      // contractor has, and a PM acting on that deletes the live document. The
      // other reviewer called THAT critical, and between "a stale file is
      // described by the delivery state instead of this list" and "the product
      // tells somebody to delete the contractor's report", only one is
      // recoverable.
      //
      // `IS DISTINCT FROM` rather than `<>`, because the live path is null for
      // most of a report's life and `<> null` is null, which would filter out
      // every row for exactly the reports that have nothing delivered.
      //
      // ORDERED, and both keys are needed. `abandoned_at DESC` is the useful
      // order; `dropbox_path` breaks the tie, because two rows written in one
      // transaction share a timestamp and an unordered array re-orders itself
      // on every refetch under the reader's eyes.
      const abandoned = await tx
        .select({
          dropboxPath: reportAbandonedDeliveriesTable.dropboxPath,
          deliveredAt: reportAbandonedDeliveriesTable.deliveredAt,
          abandonedAt: reportAbandonedDeliveriesTable.abandonedAt,
        })
        .from(reportAbandonedDeliveriesTable)
        .where(
          and(
            eq(reportAbandonedDeliveriesTable.reportId, reportId),
            sql`${reportAbandonedDeliveriesTable.dropboxPath} IS DISTINCT FROM (
                  SELECT s.dropbox_path
                    FROM report_dropbox_syncs s
                   WHERE s.report_id = ${reportId}
                )`,
          ),
        )
        .orderBy(
          desc(reportAbandonedDeliveriesTable.abandonedAt),
          asc(reportAbandonedDeliveriesTable.dropboxPath),
        );

      return { ...found, findings, frameRows, abandoned };
    },
    { isolationLevel: "repeatable read" },
  );

  if (!row) return null;
  const {
    report,
    ownerName,
    editorName,
    projectName,
    findings,
    sync,
    frameRows,
    abandoned,
  } = row;

  // Counted AND expiry-filtered here rather than in SQL, because the surface
  // has to tell an expired strip apart from one that never existed, and the
  // sweep that removes expired rows runs on its own hour. Between expiry and
  // the next pass the rows are still there, so a bare count would promise
  // frames the picker would then 404 on.
  const now = Date.now();
  const framesByFinding = new Map<number, number>();
  const everHadFrames = new Set<number>();
  const chosenFindings = new Set<number>();
  for (const r of frameRows) {
    // Counted BEFORE the two filters, deliberately: this is the "there were
    // frames at some point" fact, and moving it below either `continue` makes
    // `expired` unreachable and silently reports every reclaimed strip as one
    // that never existed.
    everHadFrames.add(r.findingId);
    // Same reasoning, same position, and for the same reason it must stay above
    // the filters: a chosen row is reclaimed in the same commit, so recording it
    // after the `reclaimedAt` guard would make `chosen` unreachable for ever.
    // TRUTHY, not `!== null`, and the difference is not style. A row whose
    // column is absent rather than null answers true to `!== null`, and the
    // consequence is inverted from the usual: a finding wrongly reported as
    // chosen HIDES the picker for ever and can never be corrected, because the
    // strip it would have offered is purged on the choice it never made. A
    // timestamp is always truthy, so this reads the column and nothing else.
    if (r.chosenAt) chosenFindings.add(r.findingId);
    if (r.reclaimedAt !== null) continue;
    if (r.expiresAt.getTime() <= now) continue;
    framesByFinding.set(
      r.findingId,
      (framesByFinding.get(r.findingId) ?? 0) + 1,
    );
  }
  // Joined rather than read separately, so the delivery status and the revision
  // it is compared against necessarily come from one statement. Two statements
  // inside one snapshot would have been equivalent; two statements outside one
  // would report "delivered" for a revision the contractor does not have, since
  // the sweeper writes synced_revision while a PM's edit writes revision.

  const dropbox = deriveDropboxSyncStatus(
    report.revision,
    sync,
    isDropboxDeliveryRunning(),
    // The sweeper never looks at a report older than its cutoff, so without
    // this a pre-go-live report reads as queued for a delivery that will never
    // happen. `updatedAt` and not `createdAt`: editing an old report moves it
    // back into scope, which is exactly what the wording tells a PM to do.
    { reportUpdatedAt: report.updatedAt, syncEpoch: activeDropboxSyncEpoch() },
  );

  return {
    id: report.id,
    project_id: report.projectId,
    project_name: projectName,
    walkthrough_date: report.walkthroughDate,
    summary: report.summary,
    overall_status: report.overallStatus,
    findings: orderFindingsForDisplay(findings).map(
      ({ row: f, displayOrder }) => ({
        // The row id, and NOT findingOrder, which is what this field used to
        // carry. It is what patchFinding addresses, so it has to survive a
        // neighbour being inserted or removed; a position does not. See the
        // 0.5.0 note in openapi.yaml.
        id: f.id,
        // The computed position, and NOT findingOrder either, since card
        // 86bb8wwwz. finding_order is now only the sequence within a status
        // group; the number a reader sees is where the finding actually sits.
        display_order: displayOrder,
        timestamp: f.timestamp,
        title: f.title,
        location: f.location,
        description: f.description,
        status: f.status,
        trade: f.trade,
        screenshot_url: f.screenshotPath
          ? `/api/reports/${report.id}/screenshots/${path.basename(f.screenshotPath)}`
          : null,
        // What was already DONE to the picture, not an instruction. The bytes
        // behind `screenshot_url` are the right way up, so a reader that
        // ignores this still renders correctly; it is here so a control can
        // label itself and offer "put it back" only when there is something to
        // put back.
        screenshot_rotation: f.screenshotRotation,
        // A calendar DAY, resolved here so no client ever has to pick a
        // timezone for it. Sending `f.createdAt.toISOString()` instead is the
        // conventional shape and is what makes the app and the PDF able to
        // name different days for the same finding. See report-dates.ts.
        added_on: calendarDayAt(f.createdAt),
        // The alternate frames a PM could switch this screenshot to, and WHY
        // there are none when there are none.
        //
        // A reason rather than a bare zero. Every report that existed before
        // this feature shipped answers zero for ever, because its walkthrough
        // video was deleted within an hour of generation and the frames can
        // never be captured retroactively. A surface that renders "no frames
        // available" over all of them reads as a broken feature rather than as
        // a report that predates one, and that is most of what a PM will see
        // for the first weeks.
        // THROUGH THE WIRE MAPPER. Passing the object straight out sent
        // `canRestore` camelCase into a payload whose every other multi-word
        // key is snake_case, and the client reads `can_restore`.
        frames: toWireFrameAvailability(
          describeFrameAvailability(
            framesByFinding.get(f.id) ?? 0,
            f.screenshotPath,
            everHadFrames.has(f.id),
            f.source,
            chosenFindings.has(f.id),
            // TRUTHY, not `!== null`, for the third time in this feature and
            // for the same reason: a row whose column is absent answers true to
            // `!== null`, and here that offers a PM a restore control that 404s
            // on every tap.
            Boolean(f.originalScreenshotPath),
          ),
        ),
      }),
    ),
    action_items_for_gc: report.actionItemsForGc as string[],
    created_at: report.createdAt.toISOString(),
    // Unconditional since 0.5.0, and that is a fix rather than a tidy-up.
    //
    // It used to be null whenever pdfPath was null, which made the download
    // route's new ability to build a PDF on demand completely unreachable: the
    // UI only renders a Download control when pdf_url is set, so a report whose
    // PDF write failed at generation time showed no control and could never
    // recover. A PDF is now derived from the rows rather than a stored artifact
    // that may be missing, so the URL always exists. Found by cross-model
    // review, against a commit message that claimed the recovery worked.
    pdf_url: `/api/reports/${report.id}/pdf`,
    created_by: report.createdBy,
    created_by_name: ownerName,
    revision: report.revision,
    updated_at: report.updatedAt.toISOString(),
    updated_by: report.updatedBy,
    updated_by_name: editorName,
    dropbox_sync: dropboxSyncResponse(dropbox),
    // ON `Report`, NOT ON `DropboxSync`, and that is a contract decision rather
    // than convenience. `DropboxSync` is also the 202 body of
    // `POST /:reportId/dropbox-push`, which builds from the pure
    // `DropboxSyncStatus` derived from the sync row alone. Putting the field
    // there would force a second query into that route or make a required field
    // answer `[]` on a path that never looked, and `dropbox-sync-state.ts`
    // defends its purity at length in its own docblock.
    //
    // Required and possibly empty, the same argument `created_by` makes: a
    // client that cannot see the field is talking to a stale API, which is a
    // different problem from a report with nothing abandoned.
    abandoned_copies: abandoned.map((a) => ({
      // THE FULL STORED PATH, relative to the configured root, passed through
      // as text and deliberately NOT run through `assertRelativePdfPath`.
      //
      // That guard exists because `deriveFolderPath` turns a path into a folder
      // and a malformed one makes a SHARED LINK cover the configured root, and
      // therefore every jobsite in the account. This value creates no link: it
      // is rendered as text so a person can find the file and delete it. A
      // throw here would take down the whole report screen over a field nobody
      // can be harmed by.
      //
      // THE MOMENT THIS BECOMES TAPPABLE, THE GUARD BECOMES MANDATORY. Whoever
      // makes it a link is the one who has to add it.
      path: a.dropboxPath,
      // When Dropbox received the copy, not when we noticed it was stranded.
      delivered_at: a.deliveredAt.toISOString(),
      abandoned_at: a.abandonedAt.toISOString(),
    })),
  };
}

/**
 * Body fields that are protocol rather than content.
 *
 * Shared by both PATCH routes so they cannot drift, and asserted against the
 * live generated schemas in validate-body.test.ts so a third one cannot be
 * added to openapi.yaml and forgotten here, which would let a body carrying
 * only control fields count as an edit.
 */
const CONTROL_KEYS = ["expected_revision"] as const;

/**
 * users under a second name, so one query can join it twice.
 *
 * A report has two people on it now and they are usually different: created_by
 * filmed the walkthrough, updated_by last changed what it says. Without an
 * alias the second join is ambiguous and drizzle reuses the first one's rows.
 */
const editorsTable = alias(usersTable, "editors");

/**
 * Thrown inside a transaction to roll it back and carry the reason out.
 *
 * The finding PATCH bumps the parent's revision BEFORE writing the finding, so
 * that the concurrency guard runs first. If the finding then turns out not to
 * exist, that bump has to be undone, and returning a value would commit it: the
 * report would gain a revision, every stored PDF of it would be marked stale,
 * and nothing would actually have changed.
 */
/**
 * Is this a revision an int4 column can actually hold?
 *
 * orval generates `zod.number()` with no `.int()` for a field declared
 * `type: integer`, so 3.5, 1e30 and 2147483648 all pass validation, reach
 * `eq(reports.revision, value)`, and make Postgres raise rather than match zero
 * rows. That error is not a RollbackWith, so it escapes to the route's catch and
 * is answered as a 500: a malformed request recorded as a server fault.
 *
 * The same argument parsePathId already makes for the ids in the URL, applied to
 * the guard every write in this API carries. Guarded here rather than in the
 * spec because regeneration keeps dropping the constraint.
 */
function isUsableRevision(value: number): boolean {
  return Number.isInteger(value) && value <= 2147483647;
}

class RollbackWith extends Error {
  constructor(readonly outcome: "conflict" | "not-found") {
    super(outcome);
  }
}

/**
 * Stream a file to the client with an error listener attached.
 *
 * `fs.createReadStream(p).pipe(res)` attaches none, and pipe() does not add
 * one, so a file that disappears between the existence check and the open (or
 * any disk error mid-stream) emits an unhandled 'error' event. That escapes the
 * route's try/catch, because by then the handler has already returned.
 *
 * Nothing can be sent as JSON once bytes are on the wire, so the only correct
 * response at that point is to destroy the connection and let the client see a
 * truncated transfer rather than a silently short file. Before headers go out
 * there is still time for the documented error shape.
 */
function streamFile(
  req: Request,
  res: Response,
  filePath: string,
  message: string,
): void {
  const stream = fs.createReadStream(filePath);
  stream.on("error", (err) => {
    req.log.error({ err, filePath }, message);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(500).json({ error: message });
  });
  stream.pipe(res);
}

/**
 * Parse a path parameter that the spec declares as an integer.
 *
 * parseInt is deliberately not enough on its own: parseInt("5abc") is 5, so
 * /reports/5abc would read report 5 and answer 200 for a URL that does not
 * exist. That was survivable while every such route was a read; it is not once
 * the same parsing decides which row an edit writes to.
 */

// GET /api/reports/:reportId
router.get("/:reportId", async (req: Request, res: Response) => {
  const reportId = parsePathId(req.params.reportId);
  if (reportId === null) {
    res.status(400).json({ error: "Invalid report ID" });
    return;
  }

  try {
    const report = await buildReportResponse(reportId);
    if (!report) {
      res.status(404).json({ error: "Report not found" });
      return;
    }
    res.json(report);
  } catch (err) {
    req.log.error({ err }, "Failed to get report");
    res.status(500).json({ error: "Failed to get report" });
  }
});

// PATCH /api/reports/:reportId
//
// Every field here was drafted by an LLM from a phone video, so every one of
// them can be wrong, and until this route existed nobody could fix a single
// word before a general contractor read it.
router.patch(
  "/:reportId",
  validateBody(PatchReportBody, { controlKeys: CONTROL_KEYS }),
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    if (reportId === null) {
      res.status(400).json({ error: "Invalid report ID" });
      return;
    }

    try {
      const patch = readValidatedBody(req, PatchReportBody);

      if (!isUsableRevision(patch.expected_revision)) {
        res.status(400).json({ error: "Invalid expected_revision" });
        return;
      }

      // Built key by key rather than spread, because absent and null mean
      // different things here and a spread flattens them together.
      // walkthrough_date is nullable, so `null` is a real instruction to clear
      // it, while `undefined` means the caller did not mention the field. A
      // `{ ...patch }` would hand drizzle an object whose absent keys are
      // explicit undefined, and drizzle's .set() ignores undefined, so it would
      // work today by accident and break the moment a nullable field is added
      // that someone expects to be clearable.
      const updates: {
        summary?: string;
        overallStatus?: string;
        actionItemsForGc?: string[];
        walkthroughDate?: string | null;
      } = {};
      if (patch.summary !== undefined) updates.summary = patch.summary;
      if (patch.overall_status !== undefined)
        updates.overallStatus = patch.overall_status;
      if (patch.action_items_for_gc !== undefined)
        updates.actionItemsForGc = patch.action_items_for_gc;
      if (patch.walkthrough_date !== undefined)
        updates.walkthroughDate = patch.walkthrough_date;

      const [updated] = await db
        .update(reportsTable)
        .set({
          ...updates,
          // Incremented in SQL, never read-modify-write. Two edits arriving
          // together would otherwise both read revision 3 and both write 4,
          // and the PDF would be rebuilt once for two changes.
          revision: sql`${reportsTable.revision} + 1`,
          // The database's clock, not this process's. The column's default and
          // the migration's backfill both come from Postgres, and this value is
          // printed on the PDF next to the revision, so a skewed API clock (or
          // a second instance with a different one) could make revision 3 carry
          // an earlier timestamp than revision 2 and read as the older
          // document.
          updatedAt: DB_NOW_NAIVE,
          // Who changed what this report SAYS, which is a different question
          // from who filmed it. requireAuth guards this router so in production
          // this is always a real id; the fallback mirrors the generate route
          // rather than throwing on a request that otherwise succeeded.
          updatedBy: req.user?.id ?? null,
        })
        // The concurrency guard, in the WHERE and not as a read-then-compare.
        // Reading the revision first and checking it in JavaScript leaves a
        // window in which somebody else's edit lands, which is the exact race
        // this closes. Matching zero rows IS the conflict.
        .where(
          and(
            eq(reportsTable.id, reportId),
            eq(reportsTable.revision, patch.expected_revision),
          ),
        )
        .returning({ id: reportsTable.id });

      if (!updated) {
        // Zero rows means one of two things and they need different answers, so
        // ask which. Answering 404 for a stale revision would send a PM looking
        // for a report that is sitting right in front of them.
        const [exists] = await db
          .select({ id: reportsTable.id })
          .from(reportsTable)
          .where(eq(reportsTable.id, reportId));
        if (!exists) {
          res.status(404).json({ error: "Report not found" });
          return;
        }
        res.status(409).json({
          error: "This report changed while you were editing it",
        });
        return;
      }

      // Nothing rebuilds the PDF here on purpose. It is rebuilt on the next
      // download, so this response is fast on a jobsite connection and a
      // failing disk can never stop a PM saving a correction.
      const report = await buildReportResponse(reportId);
      if (!report) {
        res.status(404).json({ error: "Report not found" });
        return;
      }
      res.json(report);
    } catch (err) {
      req.log.error({ err }, "Failed to update report");
      res.status(500).json({ error: "Failed to update report" });
    }
  },
);

/**
 * Why a re-filing was refused, and the reason it is NOT `RollbackWith`.
 *
 * That class is shared with the finding routes, and the delete route discharges
 * it with `typeof outcome === "string"`, whose own comment warns that a second
 * outcome added to it "would fall in here and answer 409 silently rather than
 * failing to compile". Every value below needs its own answer, so they get a
 * type nothing else catches.
 *
 * Thrown rather than returned, which is the load-bearing half: drizzle commits
 * a transaction whose callback returns normally, so a refusal that returns a
 * value has already written the rows it meant to refuse.
 */
type MoveRefusalReason =
  | "report_gone"
  | "project_gone"
  | "same_project"
  | "delivery_in_progress"
  | "delivery_backing_off"
  | "moved_meanwhile";

class MoveRefusal extends Error {
  constructor(readonly reason: MoveRefusalReason) {
    super(reason);
  }
}

const MOVE_REFUSALS: Record<
  MoveRefusalReason,
  { status: number; error: string }
> = {
  report_gone: { status: 404, error: "Report not found" },
  project_gone: {
    status: 404,
    error: "That jobsite no longer exists. Refresh to see the current list.",
  },
  same_project: {
    status: 409,
    error: "This report is already filed under that jobsite.",
  },
  // ONE-WAY, and the copy says only what the test proves.
  //
  // `retry_after > now + one lease` PROVES a backoff, because `claim` can never
  // set the column further out than one lease. The inverse proves nothing: a
  // backoff inside its last five minutes is indistinguishable from a live
  // lease, and the first permanent-failure backoff is exactly five minutes, so
  // it lands in this branch rather than the proven one.
  //
  // So this reason means "busy or waiting", and the wording had to lose the
  // minute it used to promise. An earlier version of this change kept "try
  // again in a minute" here on the argument that the backoff had been split
  // out; that argument is only half true, and half of a refusal being wrong by
  // up to half an hour is the same lie in a smaller box.
  delivery_in_progress: {
    status: 409,
    error:
      "This report's delivery is busy or waiting to retry. " +
      "Try again in a few minutes.",
  },
  // A SECOND REASON RATHER THAN A SECOND USE OF THE ONE ABOVE, because the two
  // waits differ by up to half an hour and the sentence has to be true.
  //
  // `retry_after` carries a live lease, a transient backoff and a render-race
  // nudge on one column, which the delivery route documents as an ambiguity it
  // lives with. It was invisible here while `already_delivered` refused first;
  // removing that refusal puts a report waiting out a failure backoff straight
  // into this branch, and telling that PM to try again in a minute is a
  // promise the sweeper will not keep.
  //
  // They can be told apart without a new column: a lease is bounded by
  // `SYNC_LEASE_SECONDS`, so anything further out than one whole lease is a
  // backoff. See the query below.
  delivery_backing_off: {
    status: 409,
    error:
      "This report's last delivery failed and it is waiting to try again. " +
      "Re-file it once the delivery has settled.",
  },
  moved_meanwhile: {
    status: 409,
    error: "Somebody else re-filed this report. Refresh to see where it is.",
  },
};

/**
 * Is this a project id an int4 column can actually hold?
 *
 * The same argument `isUsableRevision` makes, applied to the one number this
 * route takes from a caller. orval emits `zod.number()` with no `.int()` for a
 * field declared `type: integer`, so 3.5, 1e30 and 2147483648 all pass
 * validation, reach the query as a bound parameter, and make Postgres raise on
 * the int4 comparison rather than match zero rows. That error is not a
 * MoveRefusal, so it would escape to the catch below and be answered as a 500:
 * a malformed request recorded as a server fault.
 */
function isUsableProjectId(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 2147483647;
}

/**
 * PATCH /api/reports/:reportId/project — card 86bb0vkvw.
 *
 * Re-file a walkthrough that was filed under the wrong jobsite. The recoveries
 * before this were renaming the jobsite, which relabels every other report
 * under it, and deleting the report and uploading again, which needs a video
 * the pipeline deletes on success.
 *
 * NOT a field on `PATCH /:reportId`, and that is the whole reason this route
 * exists separately. That handler writes `revision + 1` unconditionally, and
 * `routes/projects.ts` documents why a re-filing must not: the revision is the
 * optimistic-locking token an open editor is holding, so moving a report would
 * hand another PM a 409 on words this operation never touched.
 *
 * It does not write `updated_at` either, and that is a second deliberate
 * omission rather than the same one twice. `updated_at` is what lifts a report
 * older than the delivery cutoff back into scope, so writing it here would make
 * re-filing a months-old report send it to a general contractor for the first
 * time, silently, as a side effect of tidying up.
 *
 * ONLY a report this system has no record of having delivered, which is a
 * narrower claim than "the general contractor does not have it" and is stated
 * that way on purpose. The refusal reads two facts, and the reason it is not
 * `synced_at IS NULL` alone is below. What neither fact can see is a delivery
 * that uploaded and then died before recording that it had: nothing here
 * carries a trace of it, and closing that window needs somebody to ask Dropbox
 * what it actually holds.
 */
router.patch(
  "/:reportId/project",
  validateBody(MoveReportToProjectBody),
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    if (reportId === null) {
      res.status(400).json({ error: "Invalid report ID" });
      return;
    }

    try {
      const body = readValidatedBody(req, MoveReportToProjectBody);
      const targetProjectId = body.project_id;
      const expectedProjectId = body.expected_project_id;
      if (
        !isUsableProjectId(targetProjectId) ||
        !isUsableProjectId(expectedProjectId)
      ) {
        res.status(400).json({ error: "Invalid project ID" });
        return;
      }

      // READ COMMITTED, which is the default and is what this file's other
      // WRITE paths take. Deliberately NOT `repeatable read`, which the read
      // paths above use: this transaction waits on row locks, and under
      // repeatable read a wait that resolves against a changed row aborts with
      // a serialization failure instead of proceeding.
      const outcome = await db
        .transaction(async (tx) => {
          // ONE. The report, locked, and READ rather than relied on afterwards.
          //
          // `RETURNING` cannot stand in for this: it yields the row AFTER the
          // update, and `routes/projects.ts` records that same trap costing a
          // comment that was simply false. The previous jobsite is needed twice
          // and is gone the moment the update lands: once to refuse a move that
          // changes nothing, and once for the log line that is the only record
          // of where this report used to be filed.
          const [before] = await tx
            .select({ projectId: reportsTable.projectId })
            .from(reportsTable)
            .where(eq(reportsTable.id, reportId))
            .for("update");

          if (!before) throw new MoveRefusal("report_gone");
          // THE CALLER'S EXPECTATION, not the value just read. Comparing the
          // freshly read jobsite against itself can never fail, which is what
          // an earlier version of this route did: the guard was tautological
          // and the refusal it named was unreachable.
          //
          // What it protects is the confirmation step. That panel names both
          // jobsites before the tap, and it is the whole safety of an operation
          // whose likeliest mistake is picking the wrong one of two rows that
          // read alike. If somebody re-files the report while that panel is
          // open, the sentence the PM confirmed has become false, so the tap
          // must not be honoured.
          if (before.projectId !== expectedProjectId) {
            throw new MoveRefusal("moved_meanwhile");
          }
          if (before.projectId === targetProjectId) {
            throw new MoveRefusal("same_project");
          }

          // TWO. The destination, locked with KEY SHARE.
          //
          // What the lock buys is the clean 404 below instead of a foreign key
          // violation, whose code drizzle puts on `.cause` and which would
          // otherwise be answered as a 500. It does NOT buy protection from a
          // concurrent delete of the jobsite: the foreign key check on step
          // FOUR takes its own KEY SHARE on this row regardless.
          //
          // KEY SHARE rather than SHARE because it is the WEAKEST lock that
          // still blocks a delete, and it is the same mode the foreign key
          // check on step FIVE takes by itself.
          //
          // An earlier version of this comment claimed KEY SHARE avoids
          // serializing behind the rename route's FOR UPDATE. That is false:
          // FOR UPDATE conflicts with every other row lock, KEY SHARE
          // included, so a concurrent rename of this jobsite blocks this
          // transaction either way. What the weaker mode does buy is that two
          // re-filings into the same jobsite, and any plain non-key UPDATE of
          // it, do not block each other.
          const [target] = await tx
            .select({ id: projectsTable.id })
            .from(projectsTable)
            .where(eq(projectsTable.id, targetProjectId))
            .for("key share");

          if (!target) throw new MoveRefusal("project_gone");

          // THREE. The delivery record, locked, and the refusal that makes this
          // operation safe.
          //
          // `synced_at IS NULL` DOES NOT MEAN NOTHING HAS BEEN SENT. It is
          // written by `recordSuccess` alone, which runs after the upload
          // returns, so throughout the whole render-and-upload window the row
          // still reads null. Refusing on that column by itself would allow a
          // move in exactly that window: the sweeper uploads to the jobsite
          // folder it froze before the move, this statement deletes the row
          // that recorded the path, and a document about one jobsite is left in
          // another contractor's folder with nothing pointing at it.
          //
          // So the second half of the refusal is the LEASE. `claim` is
          // `UPDATE ... WHERE report_id = $1 AND coalesce(retry_after,
          // '-infinity') < now()`, a bare UPDATE that takes this row's lock, so
          // holding it here makes the two mutually exclusive in both
          // directions: a claim already held is visible as a future
          // `retry_after` and refused, and a claim attempted after this commits
          // matches zero rows and skips the tick.
          //
          // The cost, said out loud rather than hidden: `retry_after` carries
          // three meanings and nothing distinguishes a live lease from a
          // backoff, so this also refuses while a failed delivery is waiting to
          // try again. The push route on the same screen documents the same
          // ambiguity.
          //
          // NO ROW is the ordinary case and needs no lock. Postgres does not
          // gap-lock an absent row, and that is harmless here: the only writer
          // that can insert one concurrently is `markReportsBehind`, whose row
          // is pristine, which is the state this delete is trying to reach.
          const [sync] = await tx
            .select({
              syncedAt: reportDropboxSyncsTable.syncedAt,
              dropboxPath: reportDropboxSyncsTable.dropboxPath,
              // EVALUATED BY THE DATABASE, not compared against `new Date()`
              // here. `claim` writes this column as `now() AT TIME ZONE 'UTC'`
              // and tests it against the same expression, so a lease is a fact
              // in the database's clock. Reading the timestamp back and
              // comparing it with this process's clock introduces skew between
              // two machines into a decision about whether a delivery is
              // running, and the failure it buys is the one this refusal
              // exists to prevent: a lease that is live in the database
              // looking expired here, so the move proceeds while an upload is
              // in flight to the old jobsite's folder.
              leaseHeld: sql<boolean>`coalesce(${reportDropboxSyncsTable.retryAfter}, '-infinity'::timestamp) >= ${DB_NOW_NAIVE}`,
              // FURTHER OUT THAN A WHOLE LEASE, therefore not a lease.
              //
              // `claim` sets `retry_after = now() + SYNC_LEASE_SECONDS`, so a
              // live lease can never sit more than one lease ahead of now. A
              // value beyond that came from the backoff curve, whose ceiling is
              // thirty minutes. This is the only thing that separates the two
              // meanings that share this column, and it separates them without
              // a migration.
              //
              // Evaluated by the DATABASE for the same reason `leaseHeld` is:
              // the comparison is between the database's clock and a value the
              // database wrote, and routing it through this process's clock
              // puts skew between two machines into a decision about whether an
              // upload is running.
              backingOff: sql<boolean>`coalesce(${reportDropboxSyncsTable.retryAfter}, '-infinity'::timestamp) > ${DB_NOW_NAIVE} + make_interval(secs => ${activeDropboxLeaseSeconds()})`,
              // GIVEN UP ON, which makes both waits above meaningless.
              //
              // At the cap, `recordPermanentFailure` writes the counter AND a
              // twenty five minute `retry_after` in one statement, while
              // `sweeperMayServe` excludes the row for good on the counter
              // alone. So for those twenty five minutes `backingOff` is true
              // about a report that has stopped delivering permanently, and
              // refusing the move would tell a PM to wait for something that
              // is never going to happen.
              //
              // Worse than a wrong sentence: the delete below zeroes that
              // counter, which is to say re-filing is precisely the
              // intervention that revives an abandoned report. Refusing it
              // here would be the product blocking its own recovery.
              undeliverable: sql<boolean>`coalesce(${reportDropboxSyncsTable.permanentFailures}, 0) >= ${MAX_PERMANENT_SYNC_FAILURES}`,
            })
            .from(reportDropboxSyncsTable)
            .where(eq(reportDropboxSyncsTable.reportId, reportId))
            .for("update");

          if (sync) {
            // ORDER INVERTED, and the inversion is the card.
            //
            // It used to refuse `already_delivered` FIRST, and the comment here
            // argued that a delivered report re-delivering after an edit holds
            // a lease AND a `synced_at`, so naming the lease would be false:
            // the report was refused until the copy in the old folder was
            // accounted for, not until the sweeper finished.
            //
            // Accounting for that copy is exactly what this route now does, so
            // the argument inverts with it. What is left is the lease, and the
            // lease has to be checked FIRST: it means an upload may be in
            // flight to the destination frozen before the move, and this
            // transaction is about to delete the row that records where that
            // upload is going.
            //
            // The backoff is split out ahead of the lease because it is the
            // stronger statement of the two: a row more than a whole lease out
            // is provably not a live lease, so answering "a delivery is working
            // on this" would be false. Both are 409 and neither writes.
            // BOTH WAITS ARE SKIPPED for a report the sweeper has given up on.
            // Neither sentence is true of it, and the move is what revives it.
            if (!sync.undeliverable) {
              if (sync.backingOff) {
                throw new MoveRefusal("delivery_backing_off");
              }
              if (sync.leaseHeld) {
                throw new MoveRefusal("delivery_in_progress");
              }
            }

            // THE COPY LEFT BEHIND, recorded before the row that names it goes.
            //
            // Conditional on `synced_at`, NOT on `dropbox_path`. The path is
            // frozen when it is COMPUTED, before the folder exists and long
            // before anything uploads, so a report whose upload never succeeded
            // carries a path and no file. Keying off the path would record a
            // row for a file that does not exist and send somebody hunting for
            // it. `synced_at` is written only after an upload returns, so it is
            // the only column here that means "Dropbox has this".
            //
            // Inside the transaction with the delete below, so the record and
            // the removal of its source are one atomic step. A crash between
            // them would either leave the report unmoved with a spurious
            // abandoned row, or move it with the file untracked, and the second
            // is the failure this whole route is being changed to prevent.
            if (sync.syncedAt !== null && sync.dropboxPath !== null) {
              // ONE `Date`, BOUND ONCE, and used by both arms of the upsert.
              // The store's `recordSuccess` states the rule and the reason:
              // two `new Date()` calls can straddle a millisecond, and a row
              // whose two timestamps disagree by one is a row that has to be
              // reasoned about later.
              //
              // The PROCESS clock, deliberately, and NOT `now()` even though
              // the comparisons in this same transaction use the database's.
              // `delivered_at` below is copied from `synced_at`, which
              // `recordSuccess` wrote from a process clock. Taking this one
              // from the database would put two clocks in one row, and if they
              // disagreed the row would say it was abandoned before it was
              // delivered. Neither column is ever compared against a database
              // clock in a predicate; both are read for display and ordering,
              // so agreeing with each other is what matters.
              const abandonedAt = new Date();
              await tx
                .insert(reportAbandonedDeliveriesTable)
                .values({
                  reportId,
                  dropboxPath: sync.dropboxPath,
                  deliveredAt: sync.syncedAt,
                  abandonedAt,
                })
                // The same path can be stranded twice: move away, redeliver
                // into it, move away again. One row carrying the latest pair of
                // dates, never two rows and never a stale first answer.
                .onConflictDoUpdate({
                  target: [
                    reportAbandonedDeliveriesTable.reportId,
                    reportAbandonedDeliveriesTable.dropboxPath,
                  ],
                  set: {
                    deliveredAt: sync.syncedAt,
                    abandonedAt,
                  },
                });
            }

            // DELETED, not nulled column by column, and the schema argues both
            // halves. Its "ONE STAMP PER COLUMN" note describes how an UPDATE
            // that fails to name a newly added column launders it from
            // unvouched to vouched; a delete can omit nothing. And
            // `dropbox-sync-store-sql-shape.test.ts` pins that `synced_at` has
            // exactly one writer, which a reset here would break.
            //
            // The pristine row `markReportsBehind` recreates on the next tick
            // is `(report_id, behind_since, updated_at)`, so this lands in a
            // state every statement in the sweeper already handles.
            //
            // It also zeroes the give-up counter, which revives a report the
            // sweeper had abandoned. That is deliberate: the alternative traps
            // a report under the wrong jobsite with no way out, and a PM
            // re-filing it is exactly the intervention that may have fixed the
            // delivery.
            await tx
              .delete(reportDropboxSyncsTable)
              .where(eq(reportDropboxSyncsTable.reportId, reportId));
          }

          // FOUR. The move, guarded on the jobsite it was read under.
          //
          // The `project_id` term is not redundant with the row lock above. The
          // lock serializes two moves; it does not reject one whose intent was
          // formed against a jobsite the report has since left. Zero rows here
          // is that case, and it is a refusal rather than a silent success.
          const moved = await tx
            .update(reportsTable)
            .set({ projectId: targetProjectId })
            .where(
              and(
                eq(reportsTable.id, reportId),
                eq(reportsTable.projectId, before.projectId),
              ),
            )
            .returning({ id: reportsTable.id });

          if (moved.length !== 1) throw new MoveRefusal("moved_meanwhile");

          // FIVE. The upload row follows its report.
          //
          // `report_jobs.project_id` is RESTRICT and is stamped at enqueue, and
          // the project delete route clears only FAILED jobs, on the stated
          // assumption that succeeded ones cascade with their report under the
          // same jobsite. Moving the report alone breaks that assumption and
          // leaves a jobsite showing no reports that can never be deleted.
          //
          // `IS NOT NULL` is load bearing rather than defensive. A report
          // generated through `new_project_name` carries a null `project_id`
          // and the typed name instead, and the schema says exactly one of the
          // two holds the jobsite. A blanket update would set both, and no
          // check constraint would catch it.
          await tx
            .update(reportJobsTable)
            .set({ projectId: targetProjectId })
            .where(
              and(
                eq(reportJobsTable.reportId, reportId),
                isNotNull(reportJobsTable.projectId),
              ),
            );

          return {
            previousProjectId: before.projectId,
            // CONDITIONAL ON `synced_at`, matching the insert above rather
            // than merely resembling it. `dropbox_path` is frozen when the
            // path is COMPUTED, so a report whose upload never landed carries
            // one and no file. Naming it here made the operation's only
            // forensic record assert exactly what the insert refuses to.
            abandonedDropboxPath: sync?.syncedAt ? sync.dropboxPath : null,
          };
        })
        .catch((err: unknown) => {
          if (err instanceof MoveRefusal) return err;
          throw err;
        });

      if (outcome instanceof MoveRefusal) {
        const answer = MOVE_REFUSALS[outcome.reason];
        res
          .status(answer.status)
          .json({ error: answer.error, reason: outcome.reason });
        return;
      }

      // `info`, on the commit path, and it is the only forensic record of this
      // operation. Every other route in this API writes a report into its own
      // jobsite's folder; this is the first field through which a caller can
      // aim one somewhere else, and with no ownership rules anywhere in this
      // API that reach is a property of the product rather than a defect. The
      // line is what makes it answerable afterwards.
      req.log.info(
        {
          reportId,
          previousProjectId: outcome.previousProjectId,
          newProjectId: targetProjectId,
          movedBy: req.user?.id ?? null,
          // The path the sweeper had frozen for the old jobsite, which the
          // delete above removed. Null in the ordinary case, since a report
          // that has never been picked up has none. Logged for the same reason
          // the report delete route logs the files it is about to orphan: the
          // column was the only thing pointing at them.
          abandonedDropboxPath: outcome.abandonedDropboxPath,
        },
        "moved a report to another project",
      );

      const report = await buildReportResponse(reportId);
      if (!report) {
        res
          .status(404)
          .json({ error: "Report not found", reason: "report_gone" });
        return;
      }
      res.json(report);
    } catch (err) {
      req.log.error({ err, reportId }, "Failed to move report");
      res.status(500).json({ error: "Failed to move report" });
    }
  },
);

/**
 * DELETE /api/reports/:reportId — card 86bb9bxw2.
 *
 * For a walkthrough that should never have become a report: the wrong video, a
 * duplicate upload, a test run. The alternative until now was a statement typed
 * against the production database by hand.
 *
 * Hard delete rather than archive, and the reasoning is in the operation's
 * description in `openapi.yaml` rather than repeated here. The short version is
 * that archive was recommended in order to preserve the record of what was sent
 * to a general contractor, and no such record exists to preserve: a stored PDF
 * is re-rendered whenever the renderer version moves, and the Dropbox upload
 * overwrites in place.
 *
 * Three things about the ORDER below are load-bearing.
 */
router.delete(
  "/:reportId",
  validateBody(DeleteReportBody),
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    if (reportId === null) {
      res.status(400).json({ error: "Invalid report ID" });
      return;
    }

    try {
      const body = readValidatedBody(req, DeleteReportBody);

      if (!isUsableRevision(body.expected_revision)) {
        res.status(400).json({ error: "Invalid expected_revision" });
        return;
      }

      const outcome = await db
        .transaction(async (tx) => {
          // ONE. The paths are read while the rows still exist. The pipeline
          // names its screenshot directory `report_<randomUUID>`, which is not
          // derivable from the report id, and these rows hold the only pointers
          // to it. They cascade with the report, so reading them afterwards is
          // not merely awkward, it is impossible.
          //
          // Read inside the same transaction as the delete. The race it closes
          // is a concurrent manual photo upload landing a finding between the
          // read and the delete, whose file would then outlive its row.
          //
          // The transaction is NOT what closes it, and the first version of
          // this comment said it was. Postgres runs READ COMMITTED here and the
          // foreign key takes only a KEY SHARE lock, so the insert is not
          // blocked; the DELETE waits and then re-evaluates. What closes it is
          // the revision guard: `POST /:reportId/findings` bumps `revision`
          // first, so the waiting DELETE re-reads a row whose revision no
          // longer matches, matches nothing, and answers 409 with the file and
          // its row both intact. Correction from the red team, which agreed the
          // guarantee holds and disagreed with the mechanism.
          const findings = await tx
            .select({ screenshotPath: findingsTable.screenshotPath })
            .from(findingsTable)
            .where(eq(findingsTable.reportId, reportId));

          // READ BEFORE THE CASCADE DESTROYS THEM, for exactly the reason the
          // screenshot paths above are read here: these live ONLY in rows this
          // transaction is about to delete, and unlike the screenshots the
          // files they name are in the CLIENT's Dropbox, where nothing in this
          // system can reach them.
          //
          // ONE NARROW GAP, stated rather than claimed away. This read happens
          // BEFORE the DELETE below takes the report's row lock, so a re-filing
          // that commits in between inserts an abandoned row this read never
          // saw, and the cascade then removes it unlogged. It needs a delete
          // and a move of the SAME report to overlap, and it costs one path
          // missing from a best-effort forensic line rather than any product
          // behaviour. Closing it means taking the row lock before these reads,
          // which reorders a sequence this route documents at length for
          // reasons that have nothing to do with this table, so it is not this
          // card's to reorder.
          //
          // So the cascade is a decision to stop tracking files that still
          // exist. That trade is deliberate and the schema argues it: a row
          // pointing at a report nobody can open is worse than no row. What
          // would not be defensible is losing the paths entirely, and the audit
          // line below is what keeps them findable.
          const abandonedPaths = await tx
            .select({ dropboxPath: reportAbandonedDeliveriesTable.dropboxPath })
            .from(reportAbandonedDeliveriesTable)
            .where(eq(reportAbandonedDeliveriesTable.reportId, reportId));

          // TWO. The delete carries the revision guard in its own WHERE clause
          // rather than reading the row and comparing, the way every other
          // write in this API does it. A read-then-delete has a window.
          const [deleted] = await tx
            .delete(reportsTable)
            .where(
              and(
                eq(reportsTable.id, reportId),
                eq(reportsTable.revision, body.expected_revision),
              ),
            )
            // More than the id, for the reason the finding delete gives: this
            // is irreversible and nothing else records what was destroyed.
            // `pdf_path` is also the only way to find the file afterwards.
            .returning({
              id: reportsTable.id,
              pdfPath: reportsTable.pdfPath,
              summary: reportsTable.summary,
              overallStatus: reportsTable.overallStatus,
              projectId: reportsTable.projectId,
              createdBy: reportsTable.createdBy,
            });

          if (!deleted) throw new RollbackWith("conflict");

          return {
            deleted,
            screenshotPaths: findings.map((f) => f.screenshotPath),
            abandonedDropboxPaths: abandonedPaths.map((a) => a.dropboxPath),
          };
        })
        .catch((err: unknown) => {
          if (err instanceof RollbackWith) return err.outcome;
          throw err;
        });

      // `typeof`, not `=== "conflict"`. RollbackWith's outcome type is shared
      // with the finding routes and carries "not-found" too, which this route
      // never throws, so comparing against the single value leaves the compiler
      // holding a union it cannot discharge. Note what this spelling does NOT
      // do: a second outcome added to this transaction would fall in here and
      // answer 409 silently rather than failing to compile. Anything that ever
      // needs a different answer has to add its own branch above this one.
      if (typeof outcome === "string") {
        // No second query to tell "stale revision" from "already deleted" from
        // "never existed", and no 404. See the operation's 409 description: the
        // three are indistinguishable to the caller, separating them would cost
        // a query to say what a refetch says anyway, and this wording is the
        // one that is true in all three. The patch route's "somebody else
        // edited this" is a lie in the two cases where the report is simply not
        // there, and those are the reachable ones.
        res.status(409).json({
          error:
            "This report changed or was already removed. Refresh to see the current list.",
        });
        return;
      }

      // THREE. The audit line goes out the moment the transaction commits and
      // BEFORE anything that can still fail, because it is the only record that
      // this report ever existed.
      req.log.info(
        {
          reportId,
          deletedBy: req.user?.id ?? null,
          projectId: outcome.deleted.projectId,
          createdBy: outcome.deleted.createdBy,
          deletedStatus: outcome.deleted.overallStatus,
          // Truncated, deliberately. This is client jobsite narrative moving
          // from the database into the log store, which has different access
          // control and retention and is not in the logger's redact list.
          // Enough to recognise which report this was, not a second copy of the
          // deliverable. Raised by the security specialist.
          deletedSummary: outcome.deleted.summary.slice(0, 120),
          findingCount: outcome.screenshotPaths.length,
          // The paths, because they lived ONLY in the rows this transaction
          // just deleted. After a sweep that throws, this line is the only
          // thing left that can find the orphaned files on the volume.
          pdfPath: outcome.deleted.pdfPath,
          screenshotPaths: outcome.screenshotPaths,
          // Files in the CLIENT's Dropbox that this report had already left
          // behind in a previous jobsite's folder. The cascade just removed the
          // only rows naming them, and nothing here can delete the files, so
          // this line is what a person would go back to if they ever came to
          // tidy that folder up.
          abandonedDropboxPaths: outcome.abandonedDropboxPaths,
        },
        "deleted a report",
      );

      // Files come off the disk only AFTER the commit. Doing it first would
      // mean a rollback leaves a live report whose PDF and screenshots have
      // been destroyed, which is far worse than bytes left behind. Nothing here
      // can change the response: the report is already gone, and a project
      // manager standing on a jobsite can do nothing about a stubborn file.
      //
      // Nothing is sent to Dropbox from this path. The tracking row went with
      // the report through the schema's cascade, so the sweeper stops
      // considering it, and a PDF already delivered stays exactly where it is
      // in the client's own folder.
      //
      // The cascade stops the sweeper PICKING the report, not one it has
      // already claimed. `claim` commits and the upload then runs outside any
      // transaction under its own deadline, so a delete landing mid-upload does
      // not interrupt it and the file arrives after the report is gone; the
      // success write afterwards updates zero rows and raises nothing. Closing
      // that needs a lock held across a network upload, which the sweeper's
      // design rejects for liveness. Documented in the operation and softened
      // in the client's copy instead of pretended away. Raised by the red team.
      try {
        const sweep = await sweepReportArtifacts(
          {
            reportId,
            pdfPath: outcome.deleted.pdfPath,
            screenshotPaths: outcome.screenshotPaths,
          },
          {
            // Both predicates run AFTER the commit, so this report's own rows
            // are already gone and any hit is a live one.
            //
            // The `= directory` arm is not padding. `starts_with(p, dir + sep)`
            // misses a row whose screenshot_path IS the directory, and that row
            // is a reference to the very thing about to be removed
            // recursively. Nothing writes such a value today; nothing writes a
            // shared directory either, which is the whole reason this check
            // exists. Raised by cross-model review.
            isDirectoryStillReferenced: async (directory) => {
              const [row] = await db
                .select({ id: findingsTable.id })
                .from(findingsTable)
                .where(
                  // `original_screenshot_path` is here for the same reason
                  // `screenshot_path` is. After a PM replaces a picture it is
                  // the ONLY column naming the frame the pipeline chose, and a
                  // guard written to distrust the one-report-one-directory
                  // convention cannot then trust it for a second path column
                  // added later.
                  sql`(starts_with(${findingsTable.screenshotPath}, ${directory + path.sep})
                       OR ${findingsTable.screenshotPath} = ${directory}
                       OR starts_with(${findingsTable.originalScreenshotPath}, ${directory + path.sep})
                       OR ${findingsTable.originalScreenshotPath} = ${directory}
                       OR starts_with(${findingsTable.unrotatedScreenshotPath}, ${directory + path.sep})
                       OR ${findingsTable.unrotatedScreenshotPath} = ${directory})`,
                )
                .limit(1);
              return row !== undefined;
            },
            // One level down, and asymmetric without it: the directory check
            // refuses to trust the convention that says two reports never share
            // a folder, while the files inside were removed on the strength of
            // the same kind of convention. Neither column carries a unique
            // index.
            isFileStillReferenced: async (file) => {
              const [finding] = await db
                .select({ id: findingsTable.id })
                .from(findingsTable)
                .where(
                  or(
                    eq(findingsTable.screenshotPath, file),
                    eq(findingsTable.originalScreenshotPath, file),
                    // The third path column, and it is live: a finding that has
                    // been turned points `screenshot_path` at the turned copy
                    // while this one still names the picture it came from, so a
                    // guard that omitted it would reclaim the ONLY file a
                    // rotation can be undone to.
                    eq(findingsTable.unrotatedScreenshotPath, file),
                  ),
                )
                .limit(1);
              if (finding !== undefined) return true;
              const [report] = await db
                .select({ id: reportsTable.id })
                .from(reportsTable)
                .where(eq(reportsTable.pdfPath, file))
                .limit(1);
              return report !== undefined;
            },
          },
        );
        if (sweep.pipelineDirectoryUnreachable) {
          // Recorded rather than reclaimed, which is the acceptance criterion's
          // second half. A report with no screenshot path anywhere leaves its
          // `report_<uuid>` directory on the volume with nothing able to name
          // it, and that happens routinely on a host without ffmpeg.
          req.log.warn(
            { reportId },
            "deleted a report with no screenshot paths, so its pipeline directory could not be located",
          );
        }
        if (sweep.refused.length > 0) {
          // Left behind, and named. A sweep that silently skipped a path would
          // read as a clean removal in the log, which is how a containment
          // guard firing every time goes unnoticed.
          req.log.warn(
            { reportId, refused: sweep.refused },
            "deleted a report but left some artifacts on disk",
          );
        } else {
          req.log.info(
            {
              reportId,
              removedFiles: sweep.removedFiles.length,
              removedDirectories: sweep.removedDirectories.length,
            },
            "removed a deleted report's artifacts",
          );
        }
      } catch (err) {
        req.log.error(
          { err, reportId },
          "deleted a report but could not sweep its artifacts",
        );
      }

      // 204, not a 200. There is no report left to describe.
      res.status(204).end();
    } catch (err) {
      req.log.error({ err }, "Failed to delete report");
      res.status(500).json({ error: "Failed to delete report" });
    }
  },
);

// POST /api/reports/:reportId/findings
//
// A PM photographs things on a jobsite that they never narrate. Until this
// existed there was no way to get them into the report at all.
router.post(
  "/:reportId/findings",
  photoUpload.single("photo"),
  async (req: Request, res: Response) => {
    // multer has ALREADY written the upload by the time this handler runs, the
    // same as on /generate, so every exit from here has to delete it. Unlike
    // /generate there is no success path that keeps the staged file: it is
    // re-encoded into a new file under SCREENSHOTS_DIR and the staged copy is
    // never referenced again.
    const stagedPath = req.file?.path ?? null;
    const discardStaged = () => {
      if (!stagedPath) return;
      try {
        fs.unlinkSync(stagedPath);
      } catch {
        // ignore
      }
    };

    // Set once the normalised JPEG is on disk, so a later rejection can remove
    // it. A rollback that leaves the file behind is not a correctness problem
    // (nothing references it) but it is unbounded growth on a 10GB disk driven
    // by whoever is retrying.
    let writtenPhotoPath: string | null = null;
    const discardWrittenPhoto = () => {
      if (!writtenPhotoPath) return;
      try {
        fs.unlinkSync(writtenPhotoPath);
      } catch {
        // ignore
      }
    };

    // `code` is optional and is set on exactly one rejection below. It is the
    // only failure on this route a client reacts to differently, and it needs a
    // machine-readable name because the alternatives are both wrong: matching
    // the prose couples the web app to an English sentence that is reworded
    // freely, and inferring it from "the request carried a photo" proves the
    // request had one, not that it caused the failure. `Invalid report ID`
    // below is the case that makes the difference concrete, since it can answer
    // 400 to a request that did attach a photo.
    const reject = (status: number, error: string, code?: string) => {
      discardWrittenPhoto();
      discardStaged();
      res.status(status).json(code ? { error, code } : { error });
    };

    try {
      const reportId = parsePathId(req.params.reportId);
      if (reportId === null) {
        reject(400, "Invalid report ID");
        return;
      }

      // Parsed here rather than through the validateBody middleware, and that
      // is the one real difference from the PATCH routes. The middleware would
      // answer 400 before this handler ever ran, leaving the staged upload on
      // disk with nothing left to delete it. Same schema, same strictness, one
      // frame further in so the cleanup above is in scope.
      const parsed = CreateFindingMultipartBody.strict().safeParse(req.body);
      if (!parsed.success) {
        // Fixed message, no zod detail, matching the rest of this API.
        reject(400, "Invalid request body");
        return;
      }
      const body = parsed.data;

      if (!isUsableRevision(body.expected_revision)) {
        reject(400, "Invalid expected_revision");
        return;
      }

      // Normalised BEFORE the transaction, deliberately. Decoding a 12MP HEIC
      // in pure JavaScript takes seconds, and the transaction below holds a row
      // lock on the report for exactly as long as it runs. Doing this inside it
      // would make one PM's photo upload block every other edit to the same
      // report for the duration.
      if (stagedPath) {
        const raw = await fs.promises.readFile(stagedPath);
        const normalised = await normalizePhoto(raw);
        if (!normalised) {
          // The wording lives in photo-normalizer.ts, next to the knowledge of
          // which formats are accepted, so the sentence and the list it depends
          // on cannot drift apart. That drift is exactly what card 86bb9ap6n
          // was: the sentence recited the accepted formats back at a file that
          // claimed to BE one of them.
          reject(
            400,
            photoRejectionMessage(req.file?.mimetype),
            "photo_not_readable",
          );
          return;
        }

        const dir = manualPhotoDir(reportId);
        // Made here, not at module load. storage-paths only mkdirs the fixed
        // directories when it is first imported, so anything per-report has to
        // create itself or the write fails with ENOENT on a server that has
        // been running perfectly well.
        await fs.promises.mkdir(dir, { recursive: true });
        // Random, not derived from the finding id, because the file is written
        // before the row exists. 16 bytes of entropy cannot collide, which
        // matters more than being able to read the id out of the name: the
        // ownership check on the read path matches this basename against the
        // finding's stored path, so a collision across reports would serve one
        // report's photo under another's URL.
        const filename = `photo_${randomBytes(16).toString("hex")}.jpg`;
        writtenPhotoPath = path.join(dir, filename);
        await fs.promises.writeFile(writtenPhotoPath, normalised);
      }

      const outcome = await db
        .transaction(async (tx) => {
          // ORDER IS THE WHOLE MECHANISM HERE, and getting it backwards is a
          // silent data bug rather than a failure. Cross-model review of this
          // card's design caught it before any of this was written.
          //
          // The guarded bump goes FIRST because it takes a row lock on the
          // report, which is what serialises two PMs adding a finding at the
          // same moment. Reading max(finding_order) before it would let request
          // B read 5, block on A's lock, watch A commit as revision 11 with
          // order 6, then have its own guard against revision 11 succeed and
          // insert a SECOND order 6. Same transaction, duplicate position, no
          // error anywhere. The unique index added by migration 0009 is the
          // backstop for the day someone swaps these two statements back.
          const [bumped] = await tx
            .update(reportsTable)
            .set({
              revision: sql`${reportsTable.revision} + 1`,
              updatedAt: DB_NOW_NAIVE,
              updatedBy: req.user?.id ?? null,
            })
            .where(
              and(
                eq(reportsTable.id, reportId),
                eq(reportsTable.revision, body.expected_revision),
              ),
            )
            .returning({ id: reportsTable.id });

          // Zero rows means either a stale revision or no such report. Unlike
          // patchReport, which asks a second question to tell them apart, this
          // route cannot: it is already inside a transaction that must roll
          // back either way, and the caller learns which by refetching.
          if (!bumped) throw new RollbackWith("conflict");

          // Only now, with the report row locked and the caller's revision
          // proven current, is it safe to ask what the last position is.
          const [{ maxOrder }] = await tx
            .select({
              maxOrder: sql<number>`coalesce(max(${findingsTable.findingOrder}), 0)`,
            })
            .from(findingsTable)
            .where(eq(findingsTable.reportId, reportId));

          const [inserted] = await tx
            .insert(findingsTable)
            .values({
              reportId,
              findingOrder: Number(maxOrder) + 1,
              // Null, not "". There is no moment in a video to point at, and
              // the PDF heading drops its separator rather than printing a gap.
              timestamp: null,
              title: body.title,
              location: body.location,
              description: body.description,
              status: body.status,
              trade: body.trade ?? null,
              screenshotPath: writtenPhotoPath,
              source: "manual",
            })
            .returning({ id: findingsTable.id });

          return inserted.id;
        })
        .catch((err: unknown) => {
          if (err instanceof RollbackWith) return err.outcome;
          throw err;
        });

      if (outcome === "conflict") {
        reject(409, "This report changed while you were editing it");
        return;
      }
      if (outcome === "not-found") {
        reject(404, "Report not found");
        return;
      }

      const report = await buildReportResponse(reportId);
      if (!report) {
        reject(404, "Report not found");
        return;
      }

      // The staged upload only, never the written photo: that one is now
      // referenced by a committed row.
      discardStaged();
      // 201, not 200. A row was created, and the client needs to tell that
      // apart from the PATCH routes that answer 200 with the same body.
      res.status(201).json(report);
    } catch (err) {
      req.log.error({ err }, "Failed to add finding");
      // Not `reject`, because the response shape for an unexpected failure is
      // the generic one this API always sends; the cleanup is the same.
      discardWrittenPhoto();
      discardStaged();
      res.status(500).json({ error: "Failed to add finding" });
    }
  },
);

// PATCH /api/reports/:reportId/findings/:findingId
router.patch(
  "/:reportId/findings/:findingId",
  validateBody(PatchFindingBody, { controlKeys: CONTROL_KEYS }),
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    const findingId = parsePathId(req.params.findingId);
    if (reportId === null || findingId === null) {
      res.status(400).json({ error: "Invalid report or finding ID" });
      return;
    }

    try {
      const patch = readValidatedBody(req, PatchFindingBody);

      if (!isUsableRevision(patch.expected_revision)) {
        res.status(400).json({ error: "Invalid expected_revision" });
        return;
      }

      const updates: {
        title?: string;
        location?: string;
        description?: string;
        status?: string;
        trade?: string | null;
      } = {};
      if (patch.title !== undefined) updates.title = patch.title;
      if (patch.location !== undefined) updates.location = patch.location;
      if (patch.description !== undefined)
        updates.description = patch.description;
      if (patch.status !== undefined) updates.status = patch.status;
      if (patch.trade !== undefined) updates.trade = patch.trade;

      // One transaction, and it has to be. If the finding write committed and
      // the revision bump did not, the report would say one thing and its PDF
      // would keep saying another with nothing left to notice: the stored file
      // would still match the recorded pdf_revision, so the download route
      // would consider it fresh for ever. That is precisely the bug this card
      // exists to close, reintroduced through the back door.
      const outcome = await db
        .transaction(async (tx) => {
          // The parent's guarded bump goes FIRST, so a stale edit is refused
          // before anything is written. Doing it after the finding write would
          // mean undoing a write that had already succeeded on a request that
          // was never allowed to make it.
          //
          // The guard lives in the WHERE rather than in a read-then-compare:
          // reading the revision first leaves a window in which somebody else's
          // edit lands, which is the race this exists to close. Matching zero
          // rows IS the conflict.
          const [bumped] = await tx
            .update(reportsTable)
            .set({
              revision: sql`${reportsTable.revision} + 1`,
              // The database's clock, not this process's. The column default
              // and the migration backfill both come from Postgres, and this
              // value is printed on the PDF beside the revision, so a skewed
              // API clock could make revision 3 look older than revision 2.
              updatedAt: DB_NOW_NAIVE,
              updatedBy: req.user?.id ?? null,
            })
            .where(
              and(
                eq(reportsTable.id, reportId),
                eq(reportsTable.revision, patch.expected_revision),
              ),
            )
            .returning({ id: reportsTable.id });

          if (!bumped) throw new RollbackWith("conflict");

          const [updatedFinding] = await tx
            .update(findingsTable)
            .set(updates)
            // Both ids, matched together. Without the report_id term any
            // report's URL could edit any finding, so /reports/3/findings/91
            // would happily rewrite a finding belonging to report 5. Every
            // logged-in PM can already read every report here, so this is not a
            // privilege escalation; it is an edit landing on a document nobody
            // meant to touch, which is worse for being invisible.
            .where(
              and(
                eq(findingsTable.id, findingId),
                eq(findingsTable.reportId, reportId),
              ),
            )
            .returning({ id: findingsTable.id });

          // Rolls the parent bump back with it. Committing that bump for a
          // finding that does not exist would mark every stored PDF of an
          // untouched report stale, on exactly the requests that are probing
          // for findings they cannot reach.
          if (!updatedFinding) throw new RollbackWith("not-found");

          return "ok" as const;
        })
        .catch((err: unknown) => {
          if (err instanceof RollbackWith) return err.outcome;
          throw err;
        });

      if (outcome === "conflict") {
        // A missing report answers 409 here too, and that is deliberate rather
        // than sloppy: telling the two apart would need a second query on a
        // path that has already rolled back, to say something the caller learns
        // anyway by refetching.
        res.status(409).json({
          error: "This report changed while you were editing it",
        });
        return;
      }

      if (outcome === "not-found") {
        // Same answer for "no such report" and "that finding belongs to another
        // report", as the spec documents. Distinguishing them would confirm the
        // existence of a finding under a report id the caller guessed.
        res.status(404).json({ error: "Finding not found" });
        return;
      }

      const report = await buildReportResponse(reportId);
      if (!report) {
        res.status(404).json({ error: "Finding not found" });
        return;
      }
      res.json(report);
    } catch (err) {
      req.log.error({ err }, "Failed to update finding");
      res.status(500).json({ error: "Failed to update finding" });
    }
  },
);

/**
 * Remove one finding from a report. Card 86bb8wx7f.
 *
 * Deliberately a near copy of the PATCH above rather than a shared abstraction.
 * The guarded bump now appears four times in this file and the four carry
 * slightly different semantics; extracting a helper means picking a seam while
 * the shape is still moving. Read the PATCH's comments for why each step is
 * where it is, since they apply here unchanged.
 *
 * NO controlKeys, unlike both PATCH routes, and that is the one real difference
 * in the contract. A patch body carrying only expected_revision asks for no
 * change and has to be a 400. Here it is the entire request: the path names what
 * is being removed and the body only says which revision the caller was looking
 * at. DeleteFindingBody's minProperties is 1 for the same reason.
 *
 * The finding's extracted frame is left on disk on purpose: there is no undo,
 * and orphaned bytes on the 10GB volume are the cheaper wrong answer than
 * destroying what the PM was looking at on a mistaken tap.
 *
 * The second half of that reasoning has since expired and is corrected here
 * rather than quietly dropped. It used to say nothing else in this API deletes
 * stored media. deleteReport (86bb9bxw2) does: it removes the report PDF and
 * the whole report_<uuid> screenshot directory, which collects these orphans
 * too. So a frame outlives a finding delete, not the deletion of its report.
 */
router.delete(
  "/:reportId/findings/:findingId",
  validateBody(DeleteFindingBody),
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    const findingId = parsePathId(req.params.findingId);
    if (reportId === null || findingId === null) {
      res.status(400).json({ error: "Invalid report or finding ID" });
      return;
    }

    try {
      const body = readValidatedBody(req, DeleteFindingBody);

      if (!isUsableRevision(body.expected_revision)) {
        res.status(400).json({ error: "Invalid expected_revision" });
        return;
      }

      const outcome = await db
        .transaction(async (tx) => {
          const [bumped] = await tx
            .update(reportsTable)
            .set({
              revision: sql`${reportsTable.revision} + 1`,
              updatedAt: DB_NOW_NAIVE,
              updatedBy: req.user?.id ?? null,
            })
            .where(
              and(
                eq(reportsTable.id, reportId),
                eq(reportsTable.revision, body.expected_revision),
              ),
            )
            .returning({ id: reportsTable.id });

          if (!bumped) throw new RollbackWith("conflict");

          const [deletedFinding] = await tx
            .delete(findingsTable)
            // Both ids, matched together, for the reason the PATCH gives: without
            // the report_id term any report's URL could delete any finding, and
            // a delete landing on a document nobody meant to touch cannot be
            // undone the way a wrong edit can.
            .where(
              and(
                eq(findingsTable.id, findingId),
                eq(findingsTable.reportId, reportId),
              ),
            )
            // More than the id, and the extra columns are the whole point: this
            // is the only irreversible write in the product and nothing else
            // records what was destroyed. `reports.updated_by` is overwritten by
            // the very next edit, and pino-http's serializer logs no user, so
            // without this "who removed finding 91, and what did it say" stops
            // being answerable one edit later. Returned from the DELETE rather
            // than read back separately, because after the statement runs there
            // is nothing left to read.
            .returning({
              id: findingsTable.id,
              title: findingsTable.title,
              status: findingsTable.status,
              screenshotPath: findingsTable.screenshotPath,
              // BOTH paths, because a finding can now own two files. Deleting
              // one whose picture a PM replaced orphans the adopted frame AND
              // the one the pipeline chose, and a record that names one of them
              // is not the complete record the line below claims to be.
              originalScreenshotPath: findingsTable.originalScreenshotPath,
              // THREE now. A finding that was turned points `screenshot_path`
              // at the turned copy while this names the picture it came from,
              // so a record listing two of the three is not the complete record
              // the line below claims to be.
              unrotatedScreenshotPath: findingsTable.unrotatedScreenshotPath,
            });

          // Rolls the parent bump back with it, exactly as the PATCH does. It
          // matters more here: a PM who taps Delete twice out of doubt would
          // otherwise bump the revision on the second tap, invalidating the
          // stored PDF of a report that did not change and handing the general
          // contractor a document whose revision moved for nothing.
          if (!deletedFinding) throw new RollbackWith("not-found");

          return deletedFinding;
        })
        .catch((err: unknown) => {
          if (err instanceof RollbackWith) return err.outcome;
          throw err;
        });

      if (outcome === "conflict") {
        res.status(409).json({
          error: "This report changed while you were editing it",
        });
        return;
      }

      if (outcome === "not-found") {
        // Also the answer for a finding that was already deleted, which is the
        // common case rather than an edge one: two taps on a slow connection.
        // Telling that apart from "no such report" would confirm the existence
        // of a finding under a report id the caller guessed at.
        res.status(404).json({ error: "Finding not found" });
        return;
      }

      // The audit line, written the moment the transaction commits and BEFORE
      // anything that can still fail. It is the only record of what was
      // destroyed.
      req.log.info(
        {
          reportId,
          findingId,
          deletedBy: req.user?.id ?? null,
          deletedTitle: outcome.title,
          deletedStatus: outcome.status,
          orphanedScreenshot: outcome.screenshotPath,
          orphanedOriginalScreenshot: outcome.originalScreenshotPath,
          orphanedRotationSource: outcome.unrotatedScreenshotPath,
        },
        "deleted a finding",
      );

      // The whole report, not a 204. The revision moved and every position after
      // the deleted finding shifted up by one, so a 204 would leave the client
      // guessing at both. display_order is computed on read, so the renumbering
      // costs nothing here.
      //
      // Its own try, and this is the part that is easy to get wrong. The
      // transaction has ALREADY COMMITTED by the time this runs, so a failure
      // here is a failure to describe a delete that happened, not a failed
      // delete. Letting it fall into the outer catch answers 500, the client
      // renders "Nothing was deleted", and the PM is told the opposite of the
      // truth on the one action with no undo. Worse, the finding stays on
      // screen, so the retry sends a now-stale revision and earns a 409 that
      // says it again in different words. Raised by review.
      let report;
      try {
        report = await buildReportResponse(reportId);
      } catch (err) {
        req.log.error(
          { err, reportId, findingId },
          "deleted a finding but could not read the report back",
        );
        // 204, not a 200 with an empty body and not a 500. The delete
        // succeeded, which is what the status has to say, and 204 says
        // "succeeded, nothing to send" in the language of the protocol rather
        // than leaving a client to discover an absent body. Answering 500 here
        // would be a lie about a destructive write. The first version used a
        // bodyless 200.
        res.status(204).end();
        return;
      }
      if (!report) {
        // The report vanished between the commit and this read. Nothing sane
        // produces that today, and it still must not read as "the delete
        // failed".
        res.status(204).end();
        return;
      }
      res.json(report);
    } catch (err) {
      req.log.error({ err }, "Failed to delete finding");
      res.status(500).json({ error: "Failed to delete finding" });
    }
  },
);

/**
 * Check text a PM typed, without saving any of it. Card 86bb0vkb3.
 *
 * No controlKeys on validateBody, unlike the two PATCH routes: this body has no
 * expected_revision, because nothing is written and there is therefore nothing
 * to guard. The emptiness check inside validateBody still earns its place, and
 * for the usual reason: it runs against the PARSED body, so a request naming
 * only fields this operation does not know about is a 400 rather than a
 * cheerful 200 with no suggestions.
 */
router.post(
  "/:reportId/proofread",
  validateBody(ProofreadTextBody),
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    if (reportId === null) {
      res.status(400).json({ error: "Invalid report ID" });
      return;
    }

    const submitted = readValidatedBody(req, ProofreadTextBody);

    // Counted before the report lookup and before Gemini, so a caller cannot
    // spend the quota by hammering ids that do not exist. 429 rather than 503:
    // the client's fail-open path treats both the same and saves the text as
    // typed, but only one of them is honest about why.
    // requireAuth guards this router, so in production req.user is always set.
    // It stays optional because the type says so and because the route tests
    // mount the router bare. The log is the point, and it is the same reasoning
    // as the unowned-report fallback above: without it, remounting this router
    // outside the gate would leave a paid-model endpoint with NO budget at all
    // and nothing anywhere would say so.
    if (!req.user) {
      req.log.error(
        "proofread reached without a session; the per-user budget is not being applied",
      );
    } else if (overProofreadBudget(req.user.id)) {
      res.status(429).json({ error: "Too many checks. Try again shortly." });
      return;
    }

    // The report is looked up rather than trusted from the path, so a caller
    // cannot proofread against a report that does not exist. It is also the
    // only reason this operation is addressed under a report at all: the check
    // itself needs nothing but the text.
    const [report] = await db
      .select({ id: reportsTable.id })
      .from(reportsTable)
      .where(eq(reportsTable.id, reportId))
      .limit(1);
    if (!report) {
      res.status(404).json({ error: "Report not found" });
      return;
    }

    // A slow or unavailable model is an EXPECTED condition here, not a defect,
    // so it answers 503 rather than falling through to the 500 handler. Two
    // reasons, and the second is the one that matters. A 500 would report a
    // routine cellular-day timeout as a server fault and bury real bugs in that
    // noise. And the client MUST be able to tell "checked, nothing wrong" from
    // "could not check", because it has to tell the PM which one happened; an
    // empty edits array for both would make the failure silent, which on this
    // card is the one outcome worse than the typo.
    let result;
    try {
      result = await proofreadText(
        submitted,
        AbortSignal.timeout(PROOFREAD_TIMEOUT_MS),
      );
    } catch (err) {
      req.log.warn(
        { errorName: err instanceof Error ? err.name : typeof err, reportId },
        "Proofread unavailable; client will save the text as typed",
      );
      res.status(503).json({ error: "Could not check the text" });
      return;
    }

    // Parsed on the way OUT, the way health.ts does. The generated zod carries
    // the structural bounds from openapi.yaml (the array cap, the length caps,
    // the field enum), so this is the spec enforcing itself rather than a
    // second hand-written copy of the same numbers. The rules the guard
    // implements cannot live here, because every one of them compares the
    // response against the REQUEST.
    //
    // safeParse, and a 503 rather than a throw, and this is not defensive
    // padding. The first version used .parse() OUTSIDE the try/catch above, so
    // a single non-conforming edit fell through to the 500 handler: it lost the
    // other thirty-nine good corrections with it, reported routine model
    // behaviour as a server fault, and burned a Sentry event doing it. The
    // guard now enforces these bounds itself, so reaching this branch means a
    // real defect. It is still not the PM's problem, and they still get the
    // same fail-open path they get for any other outage.
    const outgoing = ProofreadTextResponse.safeParse(result);
    if (!outgoing.success) {
      // req.log, not the module logger, so this carries the request id like
      // every other log line in this file.
      //
      // captureException as well as logging, because this branch returns rather
      // than throws and Sentry only sees what reaches the express error
      // handler. Without it, a guardEdits defect that made every response
      // contract-violating would leave the feature completely dead in
      // production, every PM told the check did not run, and no alert
      // anywhere. That alerting is what the old 500 provided by accident and
      // what answering 503 correctly would otherwise have thrown away. The
      // Gemini-outage 503 above stays unreported: that one is not a defect.
      req.log.error(
        { issues: outgoing.error.issues, reportId },
        "Proofread produced a response that violates its own contract",
      );
      Sentry.captureException(
        new Error("Proofread response violated its own contract"),
        { extra: { issues: outgoing.error.issues, reportId } },
      );
      res.status(503).json({ error: "Could not check the text" });
      return;
    }
    res.json(outgoing.data);
  },
);

// GET /api/reports/:reportId/pdf
//
// This is where a PDF is brought up to date, not the PATCH routes. See
// ensure-fresh-pdf.ts for why the work sits on the download rather than on the
// edit.
/**
 * THE FRAME PICKER. Three routes, and the shared rules are here rather than
 * repeated on each.
 *
 * AUTHORIZATION IS THE REPORT SCOPE IN THE ROW LOOKUP, not the containment check
 * that follows it. `candidateRowsQuery` names the report and the finding in one
 * statement, so a candidate is unreachable through any other report's URL.
 * Containment and `O_NOFOLLOW` are defence in depth against a stored path, which
 * is a different threat. Saying which is which decides what the tests assert:
 * the cross-report case has to use a REAL index on a REAL finding of another
 * report, because a case using a nonexistent index passes with the scope clause
 * deleted.
 *
 * THE CLIENT SENDS INTEGERS AND NEVER A FILENAME, so `SERVABLE_SCREENSHOT_FILENAME`
 * gains no third alternation from this feature. The frame a PM adopts is written
 * as `frame_<n>.jpg`, which that alternation already accepts.
 */

/** The 1-based index of a candidate, parsed like every other integer in a URL. */
function parseFrameIndex(raw: unknown): number | null {
  // parsePathId, not a bare parseInt, and the same reasoning: "3abc" must not
  // read as 3. It also rejects 0 and negatives, which is right for a 1-based
  // index and is the difference between a 400 and a 404 for `/frames/0/image`.
  return parsePathId(raw);
}

/**
 * Stream an already-open descriptor.
 *
 * Separate from `streamFile` because the descriptor is the point: a file the
 * reclamation sweep unlinks mid-response finishes being sent rather than
 * erroring. `streamFile` opens by name and is correct for paths nothing else in
 * this process removes on a timer.
 *
 * It does NOT make the containment check and the open atomic, and an earlier
 * version of this comment said it did. See `open-regular-file.ts` for what is
 * and is not closed.
 */
function streamHandle(
  req: Request,
  res: Response,
  handle: FileHandle,
  filePath: string,
  message = "Failed to serve frame",
): void {
  // THE RESPONSE MAY ALREADY BE GONE, and this is the first thing to check
  // rather than a defensive nicety. The listener below is attached AFTER the
  // caller's awaits, so a client that disconnected during them has already
  // fired `close` and nothing will ever run it. `pipe` into a destroyed
  // writable then leaves the source paused and undestroyed, and the descriptor
  // stays open until the garbage collector takes it, which Node warns about and
  // has announced it will eventually make an error.
  //
  // Measured on a real server aborting during the pre-open await: thirty
  // aborted requests held twelve descriptors on one file at once, all of them
  // reclaimed only by a forced GC. The window is the whole of the caller's
  // work, which for the PDF route is a database read plus a possible pdfkit
  // render, and an aborted download of a multi-megabyte deliverable on a
  // jobsite cellular connection is the ordinary case rather than the
  // adversarial one.
  //
  // All four callers get this, not just the one whose card found it.
  if (res.closed || res.destroyed) {
    void handle.close().catch(() => {});
    return;
  }

  const stream = handle.createReadStream({ autoClose: true });
  stream.on("error", (err) => {
    req.log.error({ err, filePath }, message);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(500).json({ error: message });
  });
  // DESTROYED WHEN THE RESPONSE CLOSES, and `pipe` does not do this for you.
  // It unpipes on close and leaves the source paused, so a descriptor this
  // route opened deliberately stays open until garbage collection. Ten lazy
  // thumbnails cancelling as a strip scrolls, on a connection that drops, is
  // the ordinary case rather than the adversarial one, and the ceiling is
  // EMFILE for the whole process.
  //
  // A SECOND CHECK HERE WOULD BE DEAD CODE, and it was written before being
  // measured. `createReadStream` and `pipe` are two synchronous statements with
  // no await between them, so the loop cannot run a `close` handler in that
  // gap: re-checking `res.destroyed` on this line survives every test in the
  // suite because nothing can reach it. The guard that matters is at the top of
  // this function, where the caller's awaits really have let close fire.
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

/**
 * Serve one candidate's bytes, at one of the two stored sizes.
 *
 * Shared by the thumbnail and the full-size routes, which are two paths rather
 * than one path with a `size` parameter. A repeated query parameter arrives as
 * an array, so `size === "thumb"` would be false for `?size=thumb&size=thumb`
 * and the route would quietly serve all ten full frames to a jobsite connection.
 * Two paths cannot express that bug, and they are separately cacheable.
 */
async function serveCandidateImage(
  req: Request,
  res: Response,
  which: "thumb" | "full",
): Promise<void> {
  const reportId = parsePathId(req.params.reportId);
  const findingId = parsePathId(req.params.findingId);
  const frameIndex = parseFrameIndex(req.params.frameIndex);
  if (reportId === null || findingId === null || frameIndex === null) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  try {
    const live = await listCandidates(db, reportId, findingId, new Date());
    const row = live.find((r) => r.frameIndex === frameIndex);
    // THE SAME LIVENESS FILTER AS THE LIST, deliberately. The URL is
    // deterministic, so a looser filter here would keep serving a frame that a
    // choice has already withdrawn, for as long as its unlink is pending.
    if (!row) {
      res.status(404).json({ error: "Frame not found" });
      return;
    }

    const filePath = which === "thumb" ? row.thumbPath : row.path;
    const contained = await containedIn(SCREENSHOTS_DIR, filePath);
    if (contained.kind !== "inside") {
      // Defence in depth, and a refusal is logged rather than surfaced: a stored
      // path that has left the tree is an operator problem, and the caller
      // learns nothing useful from the distinction.
      req.log.error(
        { filePath, reason: contained.kind },
        "Refused to serve a frame from outside the screenshots tree",
      );
      res.status(404).json({ error: "Frame not found" });
      return;
    }

    const opened = await openRegularFile(contained.path);
    if (!opened.ok) {
      // ENOENT here is ROUTINE, not an error: the sweep removes strip
      // directories on its own hour and a PM can be looking at a strip when it
      // goes. A 500 would report a server fault for the system working.
      res.status(404).json({ error: "Frame not found" });
      return;
    }

    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Content-Length", String(opened.size));
    // Immutable, and it is true rather than optimistic: the bytes at
    // (report, finding, index) are written once by the extraction and never
    // rewritten. A choice does not change them, it withdraws them. Without this
    // the strip re-downloads its thumbnails every time it opens: measured on
    // real 1080x1920 footage, about 239KB for a ten frame strip. That figure is
    // recorded once, beside `STRIP_THUMB_MAX_EDGE` in `frame-strip.ts`, and is
    // repeated here only because this is the line that decides whether it is
    // paid twice; if the two ever disagree, that file is the one that measured
    // it. Thumbnails written under an earlier cap keep their own size until the
    // retention sweep takes them, so the served population is mixed.
    res.setHeader("Cache-Control", "private, max-age=604800, immutable");
    streamHandle(req, res, opened.handle, contained.path);
  } catch (err) {
    req.log.error({ err }, "Failed to serve frame");
    res.status(500).json({ error: "Failed to serve frame" });
  }
}

// GET /api/reports/:reportId/findings/:findingId/frames
router.get(
  "/:reportId/findings/:findingId/frames",
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    const findingId = parsePathId(req.params.findingId);
    if (reportId === null || findingId === null) {
      res.status(400).json({ error: "Invalid report or finding ID" });
      return;
    }

    try {
      const rows = await listCandidates(db, reportId, findingId, new Date());
      if (rows.length === 0) {
        // An empty strip and a finding that does not belong to this report are
        // the same answer for the same reason patchFinding gives: telling them
        // apart confirms the existence of a finding under a guessed report.
        res.status(404).json({ error: "No frames available" });
        return;
      }

      const base = `/api/reports/${reportId}/findings/${findingId}/frames`;
      const narratedMs = narratedMomentMs(rows);
      res.json({
        frames: rows.map((r) => ({
          frame_index: r.frameIndex,
          offset_ms: r.offsetMs,
          // Signed, and relative to the moment the finding describes. Computed
          // here because the finding's timestamp is a TEXT column, so a client
          // would have to parse "HH:MM:SS" to subtract it, and because an
          // absolute time rendered in the picker would put a third MM:SS value
          // beside the finding's own timestamp and its date, which is a
          // collision this product has already had to fix once.
          relative_ms: r.offsetMs - narratedMs,
          thumb_url: `${base}/${r.frameIndex}/thumbnail`,
          full_url: `${base}/${r.frameIndex}/image`,
        })),
      });
    } catch (err) {
      req.log.error({ err }, "Failed to list frames");
      res.status(500).json({ error: "Failed to list frames" });
    }
  },
);

/**
 * The moment the finding describes, in milliseconds, as the offsets measure it.
 *
 * FROM THE FINDING'S OWN TIMESTAMP, not from the midpoint of the frames. The
 * midpoint is the same number only when the window was not clamped, and
 * `stripWindow` clamps at both ends: a finding two seconds into a walkthrough
 * gets a window starting at zero, so its frames run from minus two to plus five
 * and their midpoint is a second and a half AFTER the thing being described. A
 * strip that labelled that midpoint "the narrated moment" would be wrong by more
 * than the sampling interval, on exactly the findings at the edges of a video.
 *
 * The fallback exists because this must not be able to emit NaN into JSON.
 * `timestampToSeconds` answers NaN for a string it cannot parse, and while
 * `extractStrip` refuses to capture anything for such a finding, that invariant
 * lives in another module and this one does not get to assume it. Where the
 * timestamp is unusable the window midpoint is the best available answer and is
 * off by at most the clamp.
 */
function narratedMomentMs(
  rows: ReadonlyArray<{ offsetMs: number; findingTimestamp: string | null }>,
): number {
  const stamp = rows[0]?.findingTimestamp;
  if (stamp) {
    const seconds = timestampToSeconds(stamp);
    if (Number.isFinite(seconds)) return Math.round(seconds * 1000);
  }
  const offsets = rows.map((r) => r.offsetMs);
  return Math.round((Math.min(...offsets) + Math.max(...offsets)) / 2);
}

// GET .../frames/:frameIndex/thumbnail
router.get(
  "/:reportId/findings/:findingId/frames/:frameIndex/thumbnail",
  async (req: Request, res: Response) => {
    await serveCandidateImage(req, res, "thumb");
  },
);

// GET .../frames/:frameIndex/image
router.get(
  "/:reportId/findings/:findingId/frames/:frameIndex/image",
  async (req: Request, res: Response) => {
    await serveCandidateImage(req, res, "full");
  },
);

/**
 * Write bytes under a name nothing else may already own.
 *
 * The same contract as `copyFrameExclusive`, for bytes this process produced
 * rather than a file it is copying. A name already taken is TOLERATED, because
 * the rotated name is derived from the source and the angle: only a previous
 * visit to this same angle, or an attempt that died before committing, can have
 * written it, and both hold the same picture.
 *
 * A failed write removes its own leftover. `ENOSPC` on a 10GB disk can leave a
 * truncated file behind, and because the name is deterministic that leftover
 * would then be served for ever as the rotated picture. Only this function
 * knows the write was its own.
 */
/**
 * The bytes of a screenshot this process is about to derive from, or null when
 * the path names nothing usable.
 *
 * SHARED BY ALL THREE WRITERS, and that is the point of it being a function
 * rather than three inline closures. Turning a picture, adopting a frame at an
 * angle and restoring an original at an angle all read a stored path and hand it
 * to the same encoder, so they have to agree about what counts as readable.
 * `O_NOFOLLOW` and the containment check are the agreement.
 *
 * A refusal is null rather than a throw because "the file is gone" is an ordinary
 * outcome on this disk: the reclamation sweep and a deleted report both reach it.
 * The caller decides whether its own moment makes that routine or a fault.
 */
async function readScreenshotBytes(filePath: string): Promise<Buffer | null> {
  const contained = await containedIn(SCREENSHOTS_DIR, filePath);
  if (contained.kind !== "inside") return null;
  const opened = await openRegularFile(contained.path);
  if (!opened.ok) return null;
  try {
    return await opened.handle.readFile();
  } finally {
    await opened.handle.close();
  }
}

async function writeScreenshotExclusive(
  to: string,
  bytes: Buffer,
): Promise<boolean> {
  try {
    await fs.promises.writeFile(to, bytes, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      // A SHORT WRITE POISONS THE NAME FOR EVER otherwise, exactly as it would
      // for `copyFrameExclusive`. `ENOSPC` on a 10GB disk can leave a truncated
      // file behind and throw, and because the name is deterministic that
      // leftover is what every later attempt at this angle would adopt.
      await fs.promises.rm(to, { force: true }).catch(() => {});
      throw err;
    }
    // THE BYTES ARE COMPARED, not assumed. Tolerating any file already at this
    // name is right for a clean retry and wrong for the case that produces a
    // damaged one: `writeFile` is not atomic, so a kill, an OOM or a container
    // restart part way through leaves a TRUNCATED file under the exact name the
    // next attempt derives. Returning `false` there would point the finding at
    // it permanently, serve it to the PM and embed it in the document the
    // contractor receives. `copyFrameExclusive` compares for the same reason.
    const existing = await openRegularFile(to);
    if (!existing.ok) throw err;
    try {
      const found = await existing.handle.readFile();
      if (!found.equals(bytes)) throw err;
    } finally {
      await existing.handle.close();
    }
    return false;
  }
}

// POST /api/reports/:reportId/findings/:findingId/rotation
router.post(
  "/:reportId/findings/:findingId/rotation",
  validateBody(RotateFindingScreenshotBody, { controlKeys: CONTROL_KEYS }),
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    const findingId = parsePathId(req.params.findingId);
    if (reportId === null || findingId === null) {
      res.status(400).json({ error: "Invalid report or finding ID" });
      return;
    }

    try {
      const body = readValidatedBody(req, RotateFindingScreenshotBody);

      if (!isUsableRevision(body.expected_revision)) {
        res.status(400).json({ error: "Invalid expected_revision" });
        return;
      }

      // The generated schema already narrows this to the four literals, so this
      // is a second mechanism rather than the only one. It is here because the
      // column outlives the route: the CHECK constraint in the schema is the
      // last line of defence and drizzle wraps a driver error with `code` and
      // `constraint` on `.cause`, which is the trap that once turned every
      // refusal in this product into a 500. A validator that answers 400 is
      // what a caller should ever meet.
      if (!isRotation(body.rotation)) {
        res.status(400).json({ error: "Invalid rotation" });
        return;
      }

      const userId = req.user?.id ?? null;

      // THE CATCH IS CHAINED ONTO THE TRANSACTION, never inside the callback.
      // A sentinel caught within its own callback never crosses the transaction
      // boundary, so the writes it was raised to undo commit anyway.
      const outcome = await db
        .transaction((tx) =>
          rotateScreenshot(
            {
              lockReport: (id) =>
                tx
                  .select({ id: reportsTable.id })
                  .from(reportsTable)
                  .where(eq(reportsTable.id, id))
                  .for("update"),
              lockFinding: (rid, fid) =>
                tx
                  .select({
                    screenshotPath: findingsTable.screenshotPath,
                    screenshotRotation: findingsTable.screenshotRotation,
                    unrotatedScreenshotPath:
                      findingsTable.unrotatedScreenshotPath,
                  })
                  .from(findingsTable)
                  .where(
                    and(
                      eq(findingsTable.id, fid),
                      eq(findingsTable.reportId, rid),
                    ),
                  )
                  .for("update"),
              bumpReport: (id, expectedRevision, uid) =>
                tx
                  .update(reportsTable)
                  .set({
                    revision: sql`${reportsTable.revision} + 1`,
                    // EXPLICIT, and not decoration. The column forbids
                    // `$onUpdate`, so it moves only where a route moves it, and
                    // delivery eligibility is anchored on it. A bump without it
                    // rebuilds the PDF on the next download and NEVER
                    // re-delivers the corrected report to the client's Dropbox,
                    // which is the acceptance criterion of this card.
                    updatedAt: DB_NOW_NAIVE,
                    updatedBy: uid,
                  })
                  .where(
                    and(
                      eq(reportsTable.id, id),
                      eq(reportsTable.revision, expectedRevision),
                    ),
                  )
                  .returning({ id: reportsTable.id }),
              setRotation: (fid, rid, next) =>
                tx
                  .update(findingsTable)
                  .set({
                    screenshotPath: next.screenshotPath,
                    screenshotRotation: next.screenshotRotation,
                    unrotatedScreenshotPath: next.unrotatedScreenshotPath,
                  })
                  .where(
                    and(
                      eq(findingsTable.id, fid),
                      eq(findingsTable.reportId, rid),
                    ),
                  )
                  .returning({ id: findingsTable.id }),
            },
            {
              reportId,
              findingId,
              rotation: body.rotation,
              expectedRevision: body.expected_revision,
              userId,
              readSource: readScreenshotBytes,
              writeExclusive: writeScreenshotExclusive,
              discard: async (filePath) => {
                await fs.promises.rm(filePath, { force: true }).catch(() => {});
              },
              withinRoot: async (candidate) =>
                (await containedIn(SCREENSHOTS_DIR, candidate)).kind ===
                "inside",
            },
          ),
        )
        .catch(rotateRefusalFromRollback);

      if (!outcome.ok) {
        switch (outcome.kind) {
          case "gone":
            res.status(410).json({
              error: "That picture is no longer available",
            });
            return;
          case "revision_conflict":
            res.status(409).json({
              error: "This report changed while you were looking at it",
            });
            return;
          default:
            res.status(404).json({ error: "Nothing to turn" });
            return;
        }
      }

      // Committed, so a failed read-back is not a failed rotation.
      const report = await buildReportResponse(reportId).catch((err) => {
        req.log.error(
          { err },
          "Turned the screenshot but could not read the report back",
        );
        return null;
      });
      if (!report) {
        res.status(204).end();
        return;
      }
      res.json(report);
      return;
    } catch (err) {
      req.log.error({ err }, "Failed to turn a screenshot");
      res.status(500).json({ error: "Failed to turn the screenshot" });
      return;
    }
  },
);

// POST /api/reports/:reportId/findings/:findingId/frame
router.post(
  "/:reportId/findings/:findingId/frame",
  validateBody(ChooseFindingFrameBody, { controlKeys: CONTROL_KEYS }),
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    const findingId = parsePathId(req.params.findingId);
    if (reportId === null || findingId === null) {
      res.status(400).json({ error: "Invalid report or finding ID" });
      return;
    }

    try {
      const body = readValidatedBody(req, ChooseFindingFrameBody);

      if (!isUsableRevision(body.expected_revision)) {
        res.status(400).json({ error: "Invalid expected_revision" });
        return;
      }

      // EXACTLY ONE of the two, and neither is inferred. This operation changes
      // what a general contractor receives, so an ambiguous body is refused
      // rather than resolved by a default. The generated zod marks both optional
      // because OpenAPI cannot express "one of these", so the choice is made
      // here.
      const restoring = body.restore_original === true;
      const adopting = body.frame_index !== undefined;
      if (restoring === adopting) {
        res.status(400).json({
          error: "Send either frame_index or restore_original, not both",
        });
        return;
      }

      // THE SAME PARSER THE URL FORM USES. `Number.isInteger` alone accepts 0
      // and negatives, which then reach the store and come back as 404: a
      // caller is sent looking for a frame that cannot exist under a 1-based
      // index, and the two spellings of the same value disagree about which
      // status they answer. One parser, one contract.
      const bodyIndex = adopting ? parseFrameIndex(body.frame_index) : null;
      if (adopting && bodyIndex === null) {
        res.status(400).json({ error: "Invalid frame_index" });
        return;
      }

      const userId = req.user?.id ?? null;

      if (restoring) {
        const outcome = await db
          .transaction((tx) =>
            restoreOriginal(tx, {
              reportId,
              findingId,
              expectedRevision: body.expected_revision,
              userId,
              originalIsUsable: async (candidate) => {
                const contained = await containedIn(SCREENSHOTS_DIR, candidate);
                if (contained.kind !== "inside") return false;
                const opened = await openRegularFile(contained.path);
                if (!opened.ok) return false;
                await opened.handle.close();
                return true;
              },
              // THE SAME FOUR THE ROTATION ROUTE INJECTS, and deliberately the
              // same functions rather than near-copies: putting the original
              // back at the PM's angle is the same write the rotation route
              // performs, so it has to tolerate the same collisions and clean up
              // the same way.
              readSource: readScreenshotBytes,
              writeExclusive: writeScreenshotExclusive,
              withinRoot: async (candidate) =>
                (await containedIn(SCREENSHOTS_DIR, candidate)).kind ===
                "inside",
              discardFrame,
            }),
          )
          .catch(refusalFromRollback);
        if (!outcome.ok) {
          if (outcome.kind === "revision_conflict") {
            res.status(409).json({
              error: "This report changed while you were looking at it",
            });
            return;
          }
          res.status(404).json({ error: "Nothing to restore" });
          return;
        }
        // Committed, so a failed read-back is not a failed restore. See the
        // note on the adopt path below.
        const report = await buildReportResponse(reportId).catch((err) => {
          req.log.error(
            { err },
            "Restored the original but could not read the report back",
          );
          return null;
        });
        if (!report) {
          // 204, the same answer `deleteFinding` gives for the same situation.
          // A 200 with an invented body would violate the declared `Report`
          // response and hand a typed client an object with no `revision`.
          res.status(204).end();
          return;
        }
        res.json(report);
        return;
      }

      // THE CATCH IS CHAINED ONTO THE TRANSACTION, never inside the callback.
      // A rollback sentinel caught inside its own callback never crosses the
      // transaction boundary, so the writes it was raised to undo commit
      // anyway: the mechanism is present, correct in shape, and completely
      // inert. Three of the four review rounds on this feature left a version
      // of that behind. The three other guarded transactions in this file are
      // written the same way for the same reason.
      const outcome = await db
        .transaction((tx) =>
          chooseCandidate(tx, {
            reportId,
            findingId,
            frameIndex: bodyIndex as number,
            expectedRevision: body.expected_revision,
            userId,
            now: new Date(),
            copyFrame: copyFrameExclusive,
            discardFrame,
            withinRoot: async (candidate) =>
              (await containedIn(SCREENSHOTS_DIR, candidate)).kind === "inside",
            // Adopting carries the PM's angle into the frame it adopts, which
            // means a second write, so this path now needs the reader and the
            // byte-comparing writer the rotation route already uses.
            readSource: readScreenshotBytes,
            writeExclusive: writeScreenshotExclusive,
          }),
        )
        .catch(refusalFromRollback);

      if (!outcome.ok) {
        switch (outcome.kind) {
          case "not_found":
            res.status(404).json({ error: "Frame not found" });
            return;
          case "gone":
            res.status(410).json({
              error: "Those frames are no longer available",
            });
            return;
          case "already_chosen":
            res.status(409).json({
              error: "A different frame was already chosen for this finding",
            });
            return;
          default:
            res.status(409).json({
              error: "This report changed while you were looking at it",
            });
            return;
        }
      }

      // AFTER the commit, and never inside it. The purge is disk housekeeping
      // and the choice is already durable, so a failure here is a leak the
      // hourly sweep collects rather than a request the PM should be told
      // failed. It is also why the rows are reclaimed in the transaction: a row
      // marked reclaimed is not listed and not servable, whatever the
      // filesystem does next.
      if (!outcome.repeat && outcome.stripDir) {
        const removal = await removeStripDirectory(
          SCREENSHOTS_DIR,
          outcome.stripDir,
        );
        if (!removal.removed && removal.reason !== "absent") {
          req.log.warn(
            { dir: outcome.stripDir, reason: removal.reason },
            "Could not purge a strip directory after a choice",
          );
        }
      }

      // THE WRITE HAS COMMITTED BY HERE, so a failure reading the report back
      // is not a failed choice. Answering 500 would tell a PM their change did
      // not land when it did, and on a permanent action that is the worst
      // available lie: the sensible response to it is to try again, and the
      // retry is only harmless because the repeat branch exists. Same treatment
      // the finding delete already gives its own read-back.
      const report = await buildReportResponse(reportId).catch((err) => {
        req.log.error(
          { err },
          "Chose a frame but could not read the report back",
        );
        return null;
      });
      if (!report) {
        res.status(204).end();
        return;
      }
      res.json(report);
    } catch (err) {
      req.log.error({ err }, "Failed to choose a frame");
      res.status(500).json({ error: "Failed to choose a frame" });
    }
  },
);

router.get("/:reportId/pdf", async (req: Request, res: Response) => {
  const reportId = parsePathId(req.params.reportId);
  if (reportId === null) {
    res.status(400).json({ error: "Invalid report ID" });
    return;
  }

  try {
    // Read for the download filename. The stored file on disk keeps the name it
    // was written with; this is the name the browser saves it as, so it follows
    // the project's CURRENT name rather than whatever it was called the day the
    // report was generated.
    const [row] = await db
      .select({ id: reportsTable.id, projectName: projectsTable.name })
      .from(reportsTable)
      .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
      .where(eq(reportsTable.id, reportId));

    if (!row) {
      res.status(404).json({ error: "PDF not found" });
      return;
    }

    // Rebuilds when the stored file is stale, missing, or was never written,
    // and returns null only when there is genuinely nothing to serve. A report
    // whose PDF write failed at generation time is downloadable from here now,
    // where it used to 404 for ever.
    const pdfPath = await ensureFreshPdf(reportId);
    if (!pdfPath) {
      res.status(404).json({ error: "PDF not found" });
      return;
    }

    // OPENED BEFORE A SINGLE HEADER IS SET, and the order is the assertion.
    // Setting the PDF content type first and discovering the refusal second
    // answers 404 with `Content-Type: application/pdf` on it, which is a
    // response that lies about what it carries. A test asserts the header on
    // the refusal rather than the body, because the body is identical either
    // way.
    //
    // `openRegularFile` rather than opening by name, for three separate
    // reasons, and only the first is this card's:
    //
    //  1. O_NOFOLLOW refuses a symlinked final component at OPEN time. The
    //     containment check in ensure-fresh-pdf and this open are still two
    //     calls, so the check alone leaves a window; this closes the final
    //     component of it. What stays open is a link swapped into an
    //     intermediate directory between the two, which open-regular-file.ts
    //     documents and accepts.
    //  2. It hands back the DESCRIPTOR. The orphan sweep runs in this same
    //     process on its own hour and can unlink a PDF mid-response; streaming
    //     from a descriptor already held finishes the transfer instead of
    //     erroring on an entirely ordinary race.
    //  3. `streamHandle` destroys the stream when the response closes.
    //     `streamFile`'s `pipe` does not, so an aborted download of a
    //     multi-megabyte deliverable, which is what a jobsite cellular
    //     connection produces, left the source paused until garbage collection
    //     with the descriptor open. The ceiling on that was EMFILE for the
    //     whole process.
    const opened = await openRegularFile(pdfPath);
    if (!opened.ok) {
      // Logged at error even for `missing`, and that is the difference from
      // the frame routes, which fold this into a silent 404. Those serve a
      // path read straight from a row. This one has just been through a guard
      // that said the file is a plain file inside the PDF directory, so
      // reaching here at all means it stopped being one in between.
      req.log.error(
        { pdfPath, reason: opened.reason },
        "refusing to serve a report PDF the guard had just accepted",
      );
      res.status(404).json({ error: "PDF not found" });
      return;
    }

    // From here the descriptor is owned by this block until `streamHandle`
    // takes it, and everything in between has to hand it back on the way out.
    // Nothing here can throw today: `slugifyProjectName` strips the name to
    // `[a-zA-Z0-9-_ ]`, so `setHeader` cannot raise ERR_INVALID_CHAR. That is a
    // property of a function two modules away rather than of this one, and the
    // catch below would answer 500 with the descriptor still open.
    try {
      const downloadName = pdfDownloadFilename(row.id, row.projectName);

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${downloadName}"`,
      );
      // Free here and not before: the size comes from the `fstat` the open
      // already did, on the descriptor being served, so it cannot disagree with
      // the bytes. Without it a multi-megabyte deliverable goes out chunked,
      // which means no progress in the browser and a connection dropped
      // mid-transfer that looks exactly like a complete file. The frame route
      // above already does this.
      res.setHeader("Content-Length", String(opened.size));
    } catch (err) {
      await opened.handle.close().catch(() => {});
      throw err;
    }
    streamHandle(req, res, opened.handle, pdfPath, "Failed to serve PDF");
  } catch (err) {
    req.log.error({ err }, "Failed to serve PDF");
    res.status(500).json({ error: "Failed to serve PDF" });
  }
});

// POST /api/reports/:reportId/dropbox-sync
//
// The one action that revives a report the sweeper has given up on. Before this
// existed, a dead-lettered report could be brought back only by hand in psql,
// which meant a client deliverable could stop reaching the client and the only
// people who could tell were the ones with database access.
//
// TAKES NO BODY, and that is the whole authorization story. The destination is
// computed by the server from the report row and the configured root folder, so
// there is no field through which a caller could aim a write somewhere else. The
// route only clears a give-up; the sweeper still decides when and where.
//
// Any signed-in PM may push any report, which matches every other route here.
// There is no role system, so that is a consequence of the product rather than
// a decision taken in this file, and it is written down so it stays deliberate.
router.post("/:reportId/dropbox-sync", async (req: Request, res: Response) => {
  const reportId = parsePathId(req.params.reportId);
  if (reportId === null) {
    res.status(400).json({ error: "Invalid report ID" });
    return;
  }

  try {
    // ONE TRANSACTION, and the row is LOCKED before it is read. The decision
    // and the write used to be separated, which is a race against the only
    // other writer of this row. The sweeper can claim a report between them,
    // and clearing `retry_after` after that releases a lease held by an upload
    // still in flight; it can also finish the delivery between them, after
    // which this endpoint answered "queued" for a report the general contractor
    // had just received. Telling a PM the contractor does not have a document
    // they do have is the exact failure this card exists to remove.
    //
    // READ COMMITTED rather than the repeatable read used on the read paths,
    // and the difference is not carelessness. Under repeatable read a locked
    // row another transaction has changed raises a serialization error instead
    // of waiting; under read committed the lock waits and then reads the row as
    // it now stands, which is what a write path wants.
    //
    // The sync row is locked FIRST and the report read after it, so the
    // revision cannot be older than the row the decision is made against.
    const outcome = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(reportDropboxSyncsTable)
        .where(eq(reportDropboxSyncsTable.reportId, reportId))
        .for("update");

      const [report] = await tx
        .select({
          revision: reportsTable.revision,
          // Read in the same statement as the revision, so the two cannot come
          // from different moments.
          updatedAt: reportsTable.updatedAt,
        })
        .from(reportsTable)
        .where(eq(reportsTable.id, reportId));

      if (!report) return { kind: "missing" as const };

      // The same scope the read path uses, and it is not decoration here.
      // Without it an out-of-scope report reads as `pending`, and one carrying
      // a dead-letter row from an earlier run reads as `stuck`: this endpoint
      // would clear that row, answer 202, and tell a PM the report is on its
      // way when the running sweeper is never going to select it.
      const scope = {
        reportUpdatedAt: report.updatedAt,
        syncEpoch: activeDropboxSyncEpoch(),
      };

      const before = deriveDropboxSyncStatus(
        report.revision,
        locked ?? null,
        isDropboxDeliveryRunning(),
        scope,
      );

      if (!canRequestDropboxPush(before.state)) {
        return { kind: "refused" as const, state: before.state };
      }

      // Clears the give-up counters and the retry clock, and NOTHING else.
      // `behind_since` is untouched on purpose: it is the anti-starvation
      // anchor, it has one writer in the sweeper's marking statement, and three
      // designs died before it worked. Re-anchoring it here would push the
      // deadline forward by the very event asking for the push.
      await tx
        .update(reportDropboxSyncsTable)
        .set({
          permanentFailures: 0,
          transientFailures: 0,
          // `retry_after` is NOT cleared, and that is the fix for the second
          // half of the same race. The column carries three meanings at once
          // and one of them is the lease held while an upload is in flight;
          // nothing here can tell a lease from a backoff, so writing null could
          // release a lease out from under a sync that is still running. A
          // stuck report has no lease to release anyway, because dead-lettering
          // sets this to null, and stuck is now the only state a push accepts.
          //
          // `now()` from the database, like every other write in this file. A
          // skewed API clock, or a second instance carrying a different one,
          // puts these rows in the wrong order against columns the sweeper
          // stamps from the database.
          updatedAt: DB_NOW_NAIVE,
        })
        .where(eq(reportDropboxSyncsTable.reportId, reportId));

      // Re-read rather than patched in memory. An update that matched no row,
      // or a column this route does not set, would otherwise be reported as
      // whatever the request assumed instead of what is there.
      const [after] = await tx
        .select()
        .from(reportDropboxSyncsTable)
        .where(eq(reportDropboxSyncsTable.reportId, reportId));

      return {
        kind: "pushed" as const,
        status: deriveDropboxSyncStatus(
          report.revision,
          after ?? null,
          isDropboxDeliveryRunning(),
          scope,
        ),
      };
    });

    if (outcome.kind === "missing") {
      res.status(404).json({ error: "Report not found" });
      return;
    }

    if (outcome.kind === "refused") {
      // 409 rather than 400: nothing about the request is malformed, the report
      // is simply not in a state a push can improve. The reason is the same
      // sentence the client renders on the disabled control, so the two cannot
      // say different things.
      res.status(409).json({
        error:
          pushUnavailableReason(outcome.state) ??
          "This report cannot be sent again right now.",
      });
      return;
    }

    req.log.info({ reportId }, "a PM asked for a report to be pushed again");
    // 202, not 200. Nothing has been delivered yet: the sweeper picks it up on
    // a later pass, and a 200 would invite the client to tell a PM the general
    // contractor has the file.
    res.status(202).json(dropboxSyncResponse(outcome.status));
  } catch (err) {
    req.log.error({ err }, "Failed to request a Dropbox push");
    res.status(500).json({ error: "Failed to request a Dropbox push" });
  }
});

// POST /api/reports/:reportId/dropbox-folder-link
//
// Where a delivered report actually lives, as something a PM can tap.
//
// A POST for an operation that reads like a GET, and that is the one decision
// here worth defending. Asking Dropbox for the link CREATES one when none
// exists, and the session cookie is `sameSite: "lax"`, which browsers send on
// top-level cross-site navigations. As a GET this would be reachable from a
// plain link, a speculative prefetch, a crawler or a link checker, each of them
// then creating sharing objects inside the client's own storage. It is
// idempotent, which is what makes the panel firing it on mount reasonable.
//
// TAKES NO BODY, the same authorization story as the push above: the folder is
// derived from the path recorded when the report was delivered, so there is no
// field through which a caller could aim a link at somewhere else.
//
// Any signed-in PM may ask for any report's folder, which matches every other
// route here. Worth restating rather than leaving unasked, because this one
// creates an access-control object in the client's Dropbox rather than moving a
// row of ours: there is no role system, so this is a consequence of the product,
// not a decision taken in this file.
//
// WHAT ACCUMULATES IN THE CLIENT'S STORAGE, stated because nobody had. The first
// request for a jobsite folder creates a durable, team-only, view-only shared
// link inside TME's own Dropbox. Nothing here records that we created it,
// nothing revokes it, and `list_shared_links` cannot tell ours from one a person
// made in the Dropbox UI. Over a year that is one permanent link per jobsite
// folder, created by this product and invisible to it.
//
// That is a conscious trade rather than an oversight: the alternative is storing
// what we created, which is the column this feature exists without, plus a
// revoke path nothing would call. It is on the card for Texas Metal to accept or
// not, because it is a change in their storage rather than in our code. If it is
// ever refused, `sharing/revoke_shared_link` plus a record of what we made is
// the only way back.
router.post(
  "/:reportId/dropbox-folder-link",
  async (req: Request, res: Response) => {
    const reportId = parsePathId(req.params.reportId);
    if (reportId === null) {
      res.status(400).json({ error: "Invalid report ID" });
      return;
    }

    // Read from the RUNNING sweeper, never from the environment. Credentials
    // being present says this server could deliver, not that anything is
    // delivering, and the panel already answers that question from the same
    // source. Two sources here would let the screen say delivery is off while
    // this route went on creating links.
    const linker = activeDropboxFolderLink();
    if (!linker) {
      res.status(409).json({
        error: "Automatic delivery to Dropbox is switched off for this site.",
        reason: "delivery_off",
      });
      return;
    }

    // DECLARED BEFORE THE TRY, for two reasons. The catch has to ask which end
    // fired, and the database reads belong inside the same budget as the Dropbox
    // call rather than outside it. `done()` is in the outer finally, so it runs
    // on every path including a throw from the first select.
    const deadline = requestDeadline(res, FOLDER_LINK_DEADLINE_MS);

    try {
      // The ORM select, never db.execute. Drizzle's node-postgres driver hands
      // back raw-SQL timestamps as STRINGS, and `synced_at` is the gate below;
      // that mistake has already cost this feature a day of delivery once.
      const [row] = await db
        .select({
          reportId: reportDropboxSyncsTable.reportId,
          syncedAt: reportDropboxSyncsTable.syncedAt,
          dropboxPath: reportDropboxSyncsTable.dropboxPath,
        })
        .from(reportDropboxSyncsTable)
        .where(eq(reportDropboxSyncsTable.reportId, reportId));

      // 404 only when the REPORT is absent. A missing sync row is a report that
      // has never been looked at by the sweeper, which is a 409 below rather
      // than a not-found: the report exists, the folder does not.
      if (!row) {
        const [report] = await db
          .select({ id: reportsTable.id })
          .from(reportsTable)
          .where(eq(reportsTable.id, reportId));
        if (!report) {
          res.status(404).json({ error: "Report not found" });
          return;
        }
      }

      // THE GATE IS `synced_at`, and neither of the two obvious alternatives.
      //
      // Not `dropbox_path`: that column is written when the path is COMPUTED,
      // before the folder exists and long before anything uploads, which both
      // the runner and the schema say in their own comments. Gating on it hands
      // out links to folders that do not exist.
      //
      // Not the derived sync state either. That answers "does Dropbox hold THIS
      // revision", so gating on `synced` would hide the link on a report whose
      // latest edit is still queued, which is exactly when a PM wants to check
      // what the contractor already has.
      if (!row?.syncedAt) {
        res.status(409).json({
          error: "This report has not reached Dropbox yet.",
          reason: "no_folder_yet",
        });
        return;
      }

      // Delivered, but the recorded path is missing. A DIFFERENT reason from
      // the one above, not a reuse, because this branch is only reachable with
      // a delivery date already on screen: telling a PM nothing has been
      // delivered while the panel says "Last delivered 14 July" two lines above
      // is the contradiction this panel exists to remove.
      if (!row.dropboxPath) {
        req.log.warn(
          { reportId },
          "a delivered report has no recorded Dropbox path, so its folder cannot be named",
        );
        res.status(409).json({
          error: "The folder for this report cannot be worked out.",
          reason: "folder_unknown",
        });
        return;
      }

      // THE ROUTE OWNS THE DEADLINE. Express hands out no AbortSignal and
      // `customFetch` sets no default timeout, so without this a hung Dropbox
      // holds this request, and the phone waiting on it, indefinitely. Ended by
      // a timer or by the client going away, whichever comes first.
      //
      // A helper rather than four lines here, because driving a timer through
      // this route means fake timers inside supertest, which freezes the sockets
      // supertest needs. `request-deadline.test.ts` drives both halves against a
      // fake response instead. That split is load-bearing: a route-level
      // assertion that the signal is aborted after the response is satisfied by
      // the close handler ALONE, so deleting the timer left it green.
      const url = await folderLinkResolver.folderLinkFor(
        linker,
        row.dropboxPath,
        deadline.signal,
      );
      res.status(200).json({ url });
    } catch (err) {
      // ONE CLASSIFICATION, made where it can be tested. See
      // `classifyDeadlineFailure`: the route's own branches cannot be driven
      // from a supertest test, because the timer needs fake timers that freeze
      // supertest's sockets and the abandoned branch deliberately writes no
      // response at all.
      const verdict = classifyDeadlineFailure(
        err,
        deadline,
        (e) => e instanceof DropboxSyncError,
        // BOTH TYPES, and the second is a sibling of the first rather than a
        // subclass for a reason written where it is declared: a `permanent`
        // kind is what the sweeper dead-letters on, and the object raising it
        // is the object the sweeper holds. Here the two mean the same thing,
        // which is that no retry changes this answer.
        (e) =>
          (e instanceof DropboxSyncError && e.kind === "permanent") ||
          e instanceof DropboxFolderMissingError,
      );

      if (verdict === "abandoned") {
        // ORDINARY, not exceptional. React Query cancels an in-flight query when
        // its last observer unsubscribes, so every PM who leaves a report while
        // "Looking up the folder." is on screen lands here, which on a jobsite
        // connection is most of them. Writing to a closed socket would throw and
        // an error line would fill the one log where the delivery pipeline's real
        // faults are visible.
        req.log.debug(
          { reportId },
          "the folder link request was abandoned before it finished",
        );
        return;
      }

      if (verdict === "timeout") {
        // A bounded wait on a third party, so 502 rather than 500, and `warn`
        // rather than `error`: a slow Dropbox is not a broken server.
        req.log.warn(
          { reportId },
          "gave up waiting on Dropbox for a folder link",
        );
        res
          .status(502)
          .json({ error: "Could not get a link to the folder just now." });
        return;
      }

      if (verdict === "unusable") {
        // TWO DIAGNOSES SHARE THIS ARM, and they are told apart here because
        // the reader they each need is different. A stored path that is not
        // the shape the sweeper writes sends somebody to the database; a
        // folder deleted in Dropbox sends somebody to Dropbox. Answering both
        // with "not the shape the sweeper writes" would have sent every reader
        // to the wrong one.
        const missing = err instanceof DropboxFolderMissingError;
        req.log.warn(
          { err, reportId },
          missing
            ? "the Dropbox folder a delivered report was filed into is no longer there"
            : "refusing to name a Dropbox folder from a stored path that is not the shape the sweeper writes",
        );
        // A FIXED STRING EITHER WAY. `DropboxFolderMissingError` builds the
        // folder's full path into its message so the log names it, and that
        // path is a third party's prose about the client's own storage. The
        // panel says what this means from the `reason` alone.
        //
        // JOBSITE rather than report, matching the panel: one Dropbox folder
        // holds every report for the site. Nothing renders this string, but it
        // is the one `buildErrorMessage` folds into `ApiError.message`, so it
        // is what reaches a log or an error report, and two nouns for one
        // folder is how the next reader learns the wrong model.
        res.status(409).json({
          error: missing
            ? "This jobsite's folder was moved, renamed or deleted in Dropbox."
            : "The folder for this report cannot be worked out.",
          reason: missing ? "folder_missing" : "folder_unknown",
        });
        return;
      }

      req.log.error({ err, reportId }, "Failed to get a Dropbox folder link");

      if (verdict === "server") {
        // 500 FOR OUR FAULTS. Both selects sit inside this try, so a Postgres
        // failure used to be reported as "Dropbox could not be asked", and a
        // client cannot judge a retry when those arrive as one status.
        res.status(500).json({ error: "Failed to get a Dropbox folder link" });
        return;
      }

      // GENERIC on the way out. `classifyDropboxFailure` deliberately builds
      // Dropbox's status and summary into the error message so the sweeper can
      // store it in `last_error`, which makes it a third party's prose about the
      // client's own account. It is logged and it does not cross this boundary.
      res
        .status(502)
        .json({ error: "Could not get a link to the folder just now." });
    } finally {
      deadline.done();
    }
  },
);

// GET /api/reports/:reportId/screenshots/:filename
router.get(
  "/:reportId/screenshots/:filename",
  async (req: Request, res: Response) => {
    // parsePathId, like every other route here. This one was left on parseInt,
    // which accepts "5abc" as 5, so it kept the parsing the rest of this file
    // now declares unsafe. Harmless in itself (it stays a read, the filename is
    // regex-pinned, and ownership is matched against the report's own findings)
    // but one parser is the point.
    const reportId = parsePathId(req.params.reportId);
    const filename = path.basename(String(req.params.filename));

    if (reportId === null || !SERVABLE_SCREENSHOT_FILENAME.test(filename)) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }

    // Authorization: only serve a screenshot that belongs to THIS report. Look up
    // the report's own findings and match the requested file against their stored
    // paths. The previous version scanned every report's directory and served the
    // first filename match, checking only that the report had some finding — so a
    // request for one report's URL could return another report's frame, now that
    // screenshots share positional names across reports.
    const findings = await db
      .select({ screenshotPath: findingsTable.screenshotPath })
      .from(findingsTable)
      .where(eq(findingsTable.reportId, reportId));

    const ownedPath = resolveOwnedScreenshotPath(findings, filename);
    if (!ownedPath || !fs.existsSync(ownedPath)) {
      res.status(404).json({ error: "Screenshot not found" });
      return;
    }

    res.setHeader("Content-Type", "image/jpeg");
    streamFile(req, res, ownedPath, "Failed to serve screenshot");
  },
);

export default router;
