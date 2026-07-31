import { Router, Request, Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { db } from "@workspace/db";
import {
  reportsTable,
  findingsTable,
  usersTable,
  projectsTable,
  reportJobsTable,
} from "@workspace/db";
import { eq, desc, asc, count, inArray, and, ilike, isNull } from "drizzle-orm";
import { ListReportsQueryParams } from "@workspace/api-zod";
import {
  validateQuery,
  readValidatedQuery,
} from "../middlewares/validate-query";
import { pdfDownloadFilename } from "../lib/report-filenames";
import { resolveOwnedScreenshotPath } from "../lib/screenshots";
import { kickJobRunner } from "../lib/job-runner";
import { VIDEOS_DIR } from "../lib/storage-paths";

const router = Router();

// A jobsite name has to fit in a filename. report-filenames.ts slugifies it into
// `report-<id>-<slug>-site-readiness.pdf`, and most filesystems cap a single name
// at 255 bytes. 120 leaves room for the id and the suffix while being far longer
// than any real name ("Perry's - Cypress Wood - Bldg 2" is 31).
const MAX_PROJECT_NAME_LENGTH = 120;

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

const upload = multer({
  // The mounted disk, not os.tmpdir(). The job that consumes this file now
  // outlives the request that uploaded it, so the video has to survive a restart
  // to be retried. Writing it here to begin with also avoids moving it
  // afterwards, which would fail with EXDEV: on Render the OS temp directory and
  // the mounted disk are different filesystems.
  dest: VIDEOS_DIR,
  limits: {
    fileSize: 500 * 1024 * 1024,
    // busboy defaults fieldSize to 1MB, which would let a text field carry a
    // megabyte of jobsite name. The route rejects anything over
    // MAX_PROJECT_NAME_LENGTH anyway; this stops the bytes being buffered at all.
    fieldSize: 4096,
  },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("video/")) {
      cb(null, true);
    } else {
      cb(new Error("Only video files are accepted"));
    }
  },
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
        pdf_url: r.pdfPath ? `/api/reports/${r.id}/pdf` : null,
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
  upload.single("video"),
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

    if (
      (req.body.project_id !== undefined && rawProjectId === undefined) ||
      (req.body.new_project_name !== undefined &&
        rawNewProjectName === undefined)
    ) {
      reject(
        400,
        "project_id and new_project_name must each be sent at most once",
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
    let job;
    try {
      [job] = await db
        .insert(reportJobsTable)
        .values({
          status: "queued",
          // The project is deliberately NOT created here. Resolution stays inside
          // the report transaction, so a job that never succeeds cannot leave a
          // project behind that the PM would be unable to tell from a real one.
          projectId: existingProjectId,
          newProjectName: existingProjectId === null ? newProjectName : null,
          videoPath: tempVideoPath,
          originalFilename: videoFile.originalname,
          mimeType: videoFile.mimetype,
          createdBy: owner?.id ?? null,
        })
        .returning();
    } catch (err) {
      req.log.error({ err }, "Failed to enqueue report generation");
      reject(500, "Failed to generate report");
      return;
    }

    req.log.info(
      {
        jobId: job.id,
        projectId: existingProjectId,
        newProjectName: newProjectName || undefined,
        videoSize: videoFile.size,
        mimeType: videoFile.mimetype,
      },
      "Report generation queued",
    );

    // After the row is committed, never before: a kick that beat the insert would
    // find nothing and the job would sit queued until the next upload happened to
    // wake the runner. Fire and forget on purpose, since the whole point is not
    // to make this response wait for the work.
    kickJobRunner();

    // 202, not 200. The report does not exist yet and this is the one response
    // the client cannot treat as a finished report.
    res.status(202).json({
      job_id: job.id,
      status: job.status,
    });
  },
);

// GET /api/reports/:reportId
router.get("/:reportId", async (req: Request, res: Response) => {
  const reportId = parseInt(String(req.params.reportId), 10);
  if (isNaN(reportId)) {
    res.status(400).json({ error: "Invalid report ID" });
    return;
  }

  try {
    // Mixed join kinds, same as the list route: leftJoin on users so an unowned
    // report is still readable, innerJoin on projects because project_id is NOT
    // NULL behind a foreign key so a match is guaranteed.
    const [row] = await db
      .select({
        report: reportsTable,
        ownerName: usersTable.name,
        projectName: projectsTable.name,
      })
      .from(reportsTable)
      .leftJoin(usersTable, eq(reportsTable.createdBy, usersTable.id))
      .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
      .where(eq(reportsTable.id, reportId));

    if (!row) {
      res.status(404).json({ error: "Report not found" });
      return;
    }
    const { report, ownerName, projectName } = row;

    const findings = await db
      .select()
      .from(findingsTable)
      .where(eq(findingsTable.reportId, reportId))
      .orderBy(findingsTable.findingOrder);

    res.json({
      id: report.id,
      project_id: report.projectId,
      project_name: projectName,
      walkthrough_date: report.walkthroughDate,
      summary: report.summary,
      overall_status: report.overallStatus,
      findings: findings.map((f) => ({
        id: f.findingOrder,
        timestamp: f.timestamp,
        title: f.title,
        location: f.location,
        description: f.description,
        status: f.status,
        trade: f.trade,
        screenshot_url: f.screenshotPath
          ? `/api/reports/${report.id}/screenshots/${path.basename(f.screenshotPath)}`
          : null,
      })),
      action_items_for_gc: report.actionItemsForGc as string[],
      created_at: report.createdAt.toISOString(),
      pdf_url: report.pdfPath ? `/api/reports/${report.id}/pdf` : null,
      created_by: report.createdBy,
      created_by_name: ownerName,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get report");
    res.status(500).json({ error: "Failed to get report" });
  }
});

// GET /api/reports/:reportId/pdf
router.get("/:reportId/pdf", async (req: Request, res: Response) => {
  const reportId = parseInt(String(req.params.reportId), 10);
  if (isNaN(reportId)) {
    res.status(400).json({ error: "Invalid report ID" });
    return;
  }

  try {
    // Joined for the download filename only. The stored file on disk keeps the
    // name it was written with; this is the name the browser saves it as, so it
    // follows the project's CURRENT name rather than whatever it was called the
    // day the report was generated.
    const [row] = await db
      .select({ report: reportsTable, projectName: projectsTable.name })
      .from(reportsTable)
      .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
      .where(eq(reportsTable.id, reportId));

    if (!row) {
      res.status(404).json({ error: "PDF not found" });
      return;
    }
    const { report, projectName } = row;
    // Narrowed here rather than on row.report above: TypeScript does not carry a
    // narrowing through the destructure, and pdfPath is nullable until the PDF
    // write completes.
    const { pdfPath } = report;
    if (!pdfPath) {
      res.status(404).json({ error: "PDF not found" });
      return;
    }

    if (!fs.existsSync(pdfPath)) {
      res.status(404).json({ error: "PDF file not found on disk" });
      return;
    }

    const downloadName = pdfDownloadFilename(report.id, projectName);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${downloadName}"`,
    );
    fs.createReadStream(pdfPath).pipe(res);
  } catch (err) {
    req.log.error({ err }, "Failed to serve PDF");
    res.status(500).json({ error: "Failed to serve PDF" });
  }
});

// GET /api/reports/:reportId/screenshots/:filename
router.get(
  "/:reportId/screenshots/:filename",
  async (req: Request, res: Response) => {
    const reportId = parseInt(String(req.params.reportId), 10);
    const filename = path.basename(String(req.params.filename));

    if (isNaN(reportId) || !filename.match(/^frame_\d+\.jpg$/)) {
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
    fs.createReadStream(ownedPath).pipe(res);
  },
);

export default router;
