import { Router, Request, Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import os from "os";
import { randomUUID } from "crypto";
import { db } from "@workspace/db";
import {
  reportsTable,
  findingsTable,
  usersTable,
  projectsTable,
} from "@workspace/db";
import { eq, desc, count, inArray } from "drizzle-orm";
import { analyzeVideo } from "../lib/gemini";
import { generatePdf } from "../lib/pdf-generator";
import { extractFrame, getVideoDuration } from "../lib/frame-extractor";
import {
  pdfStorageFilename,
  pdfDownloadFilename,
} from "../lib/report-filenames";
import { resolveOwnedScreenshotPath } from "../lib/screenshots";
import { logger } from "../lib/logger";

const router = Router();

// Durable working files (screenshots + servable PDFs) live under DATA_DIR so a
// mounted Render disk survives redeploys; falls back to CWD for local dev. This
// path is deliberately swappable to object storage (R2) once the async worker is
// split into its own service — see ADR 0001 R5/R12 and card 86bb0vjr4.
const DATA_DIR = process.env.DATA_DIR ?? process.cwd();
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const SCREENSHOTS_DIR = path.join(UPLOADS_DIR, "screenshots");
const PDFS_DIR = path.join(UPLOADS_DIR, "pdfs");

[UPLOADS_DIR, SCREENSHOTS_DIR, PDFS_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// A jobsite name has to fit in a filename. report-filenames.ts slugifies it into
// `report-<id>-<slug>-site-readiness.pdf`, and most filesystems cap a single name
// at 255 bytes. 120 leaves room for the id and the suffix while being far longer
// than any real name ("Perry's - Cypress Wood - Bldg 2" is 31).
const MAX_PROJECT_NAME_LENGTH = 120;

const upload = multer({
  dest: os.tmpdir(),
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
    const [totals] = await db
      .select({ total: count() })
      .from(reportsTable);

    const statusCounts = await db
      .select({ status: reportsTable.overallStatus, cnt: count() })
      .from(reportsTable)
      .groupBy(reportsTable.overallStatus);

    const findingCount = await db.select({ total: count() }).from(findingsTable);

    const stats: Record<string, number> = {
      not_ready_count: 0,
      partially_ready_count: 0,
      ready_count: 0,
    };
    for (const row of statusCounts) {
      if (row.status === "NOT READY") stats.not_ready_count = Number(row.cnt);
      else if (row.status === "PARTIALLY READY") stats.partially_ready_count = Number(row.cnt);
      else if (row.status === "READY") stats.ready_count = Number(row.cnt);
    }

    res.json({
      total_reports: Number(totals.total),
      not_ready_count: stats.not_ready_count,
      partially_ready_count: stats.partially_ready_count,
      ready_count: stats.ready_count,
      total_findings: Number(findingCount[0].total),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get stats");
    res.status(500).json({ error: "Failed to get stats" });
  }
});

// GET /api/reports
router.get("/", async (req: Request, res: Response) => {
  try {
    // leftJoin, not innerJoin: created_by is null for every report generated
    // before ownership existed, and an inner join would silently drop them from
    // the list. The owner's name is joined rather than denormalised so renaming a
    // user does not leave stale names on old reports.
    // innerJoin on projects, and this is deliberately the OPPOSITE of the users
    // join above it. project_id is NOT NULL behind a foreign key, so a matching
    // project always exists and the inner join states that invariant. created_by
    // is nullable, so its join must stay left or every unowned report silently
    // vanishes from the list.
    const rows = await db
      .select({
        report: reportsTable,
        ownerName: usersTable.name,
        projectName: projectsTable.name,
      })
      .from(reportsTable)
      .leftJoin(usersTable, eq(reportsTable.createdBy, usersTable.id))
      .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
      .orderBy(desc(reportsTable.createdAt));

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
});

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
    // multer has ALREADY written the upload to disk by the time this handler
    // runs, up to the 500MB limit. Every exit from here on must delete it, and
    // the try/finally further down only covers what is inside it. Rejecting a
    // request before that try, which is exactly what the project validation
    // below does, would leave the file behind: an authenticated PM retrying a
    // rejected 500MB upload a few times fills the disk. Reported by three
    // independent reviewers on this diff.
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
      reject(400, "project_id and new_project_name must each be sent at most once");
      return;
    }

    const newProjectName = (rawNewProjectName ?? "").trim();
    const hasProjectId = rawProjectId !== undefined && rawProjectId !== "";

    if (hasProjectId === (newProjectName.length > 0)) {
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
    // A per-report directory with a collision-proof name. The report id is not
    // known yet (the row is inserted after frame extraction), and Date.now()
    // alone can collide for two reports generated in the same millisecond —
    // which would point both reports' findings at the same file and defeat the
    // ownership check on the read path. A UUID cannot collide.
    const reportScreenshotsDir = path.join(
      SCREENSHOTS_DIR,
      `report_${randomUUID()}`,
    );

    // Gates the screenshot-directory cleanup in the catch below. Once the
    // transaction commits, the findings rows point at files in that directory
    // and deleting it would break a live report; before it commits, nothing
    // references them and leaving them behind orphans the whole directory.
    let reportPersisted = false;

    try {
      req.log.info(
        {
          projectId: existingProjectId,
          newProjectName: newProjectName || undefined,
          videoSize: videoFile.size,
          mimeType: videoFile.mimetype,
        },
        "Starting report generation",
      );

      const geminiResult = await analyzeVideo({
        videoPath: tempVideoPath,
        mimeType: videoFile.mimetype,
        displayName: videoFile.originalname,
      });

      const videoDuration = await getVideoDuration(tempVideoPath);

      if (!fs.existsSync(reportScreenshotsDir)) {
        fs.mkdirSync(reportScreenshotsDir, { recursive: true });
      }

      // Sequential, not Promise.all. Measured in production on the Standard
      // plan: one frame costs ~1467ms, and running four at once took 6973ms
      // against 5866ms one after another — parallel is 19% SLOWER, because a
      // single ffmpeg already saturates the CPU quota and the rest is context
      // switching. (os.cpus() reports 16 here, but that is the host, not the
      // container's cgroup limit; sizing concurrency from it would pick 16 and
      // make this worse.) The win from going async is giving the event loop
      // back between frames so health checks and other requests are served —
      // not parallelism. A for-of with await is the whole mechanism; no
      // concurrency limiter is needed to express a limit of one.
      const findingsWithScreenshots: Array<
        (typeof geminiResult.findings)[number] & { screenshotPath: string | null }
      > = [];
      for (const [idx, finding] of geminiResult.findings.entries()) {
        // Use the array index, not the model-supplied finding.id: the model can
        // repeat an id and silently overwrite another finding's frame. idx + 1
        // keeps the existing 1-based names (validated as /^frame_\d+\.jpg$/) and
        // matches findingOrder, which is also idx + 1.
        const screenshotFilename = `frame_${idx + 1}.jpg`;
        const screenshotPath = path.join(reportScreenshotsDir, screenshotFilename);
        const result = await extractFrame(tempVideoPath, finding.timestamp, screenshotPath, videoDuration);
        findingsWithScreenshots.push({
          ...finding,
          screenshotPath: result.success ? screenshotPath : null,
        });
      }

      // One aggregate line per report, not one per finding: a 30-finding report
      // with no ffmpeg would otherwise bury the logs. A non-zero count here with
      // a healthy startup preflight points at bad timestamps; with a failed
      // preflight it points at the missing binary.
      const failedExtractions = findingsWithScreenshots.filter(
        (f) => f.screenshotPath === null,
      ).length;
      if (failedExtractions > 0) {
        req.log.warn(
          { failedExtractions, totalFindings: findingsWithScreenshots.length },
          "Some findings have no screenshot",
        );
      }

      // Write the report and its findings atomically. Without this, a failed
      // findings insert (a malformed finding hitting a notNull column is the
      // realistic trigger) leaves a committed report row with zero findings and
      // a null pdfPath that the list endpoint renders as a real report, with no
      // cleanup path. Every statement here MUST use tx, not db — a db call would
      // silently run outside the transaction and reintroduce the exact bug.
      //
      // Creating the project in here is what makes "New project" one user action
      // rather than two. The alternative, a separate POST /projects from the
      // client before generating, leaves a project behind whenever generation
      // fails, and the PM cannot tell that leftover apart from one that worked.
      // This transaction opens only after Gemini and ffmpeg have finished, so it
      // lasts milliseconds; that is the entire orphan window.
      const { report: insertedReport, projectName } = await db.transaction(
        async (tx) => {
          let projectId = existingProjectId;
          let resolvedProjectName = newProjectName;

          if (projectId === null) {
            const [created] = await tx
              .insert(projectsTable)
              .values({ name: newProjectName })
              .returning();
            projectId = created.id;
            resolvedProjectName = created.name;
          } else {
            const [existing] = await tx
              .select({ name: projectsTable.name })
              .from(projectsTable)
              .where(eq(projectsTable.id, projectId));
            // Guarded, because the existence check ran before Gemini and ffmpeg,
            // minutes ago. Nothing deletes a project today, so this is the
            // "impossible" branch; without the guard it is an undefined property
            // access that reads as a database failure in the logs instead of the
            // race it actually is.
            if (!existing) {
              throw new Error(
                `project ${projectId} disappeared between validation and insert`,
              );
            }
            resolvedProjectName = existing.name;
          }

          const [report] = await tx
            .insert(reportsTable)
            .values({
              projectId,
              walkthroughDate: geminiResult.walkthrough_date,
              summary: geminiResult.summary,
              overallStatus: geminiResult.overall_status,
              actionItemsForGc: geminiResult.action_items_for_gc,
              pdfPath: null,
              createdBy: owner?.id ?? null,
            })
            .returning();

          // Drizzle's .values([]) throws on an empty array, and a walkthrough
          // with zero findings is a legitimate outcome (a fully-ready site).
          // Guard it so a clean report does not turn into a 500.
          if (findingsWithScreenshots.length > 0) {
            await tx.insert(findingsTable).values(
              findingsWithScreenshots.map((f, idx) => ({
                reportId: report.id,
                findingOrder: idx + 1,
                timestamp: f.timestamp,
                title: f.title,
                location: f.location,
                description: f.description,
                status: f.status,
                trade: f.trade ?? null,
                screenshotPath: f.screenshotPath ?? null,
              })),
            );
          }

          return { report, projectName: resolvedProjectName };
        },
      );
      reportPersisted = true;

      const pdfFilename = pdfStorageFilename(insertedReport.id, projectName);
      const pdfPath = path.join(PDFS_DIR, pdfFilename);

      await generatePdf(
        geminiResult,
        findingsWithScreenshots,
        projectName,
        pdfPath,
      );

      // Deliberately outside the transaction above: generatePdf writes to the
      // filesystem and takes seconds, and holding a database transaction open
      // across it would pin a pool connection for the duration. The report and
      // its findings are already durable here; a failure updating pdfPath leaves
      // it null, which the list and detail endpoints already handle by omitting
      // the download link.
      await db
        .update(reportsTable)
        .set({ pdfPath })
        .where(eq(reportsTable.id, insertedReport.id));

      const responseFindings = findingsWithScreenshots.map((f) => ({
        id: f.id,
        timestamp: f.timestamp,
        title: f.title,
        location: f.location,
        description: f.description,
        status: f.status,
        trade: f.trade ?? null,
        screenshot_url: f.screenshotPath
          ? `/api/reports/${insertedReport.id}/screenshots/${path.basename(f.screenshotPath)}`
          : null,
      }));

      res.json({
        id: insertedReport.id,
        project_id: insertedReport.projectId,
        project_name: projectName,
        walkthrough_date: insertedReport.walkthroughDate,
        summary: geminiResult.summary,
        overall_status: geminiResult.overall_status,
        findings: responseFindings,
        action_items_for_gc: geminiResult.action_items_for_gc,
        created_at: insertedReport.createdAt.toISOString(),
        pdf_url: `/api/reports/${insertedReport.id}/pdf`,
        // Straight from the session. The row was just written with this id, so
        // re-reading it through a join would only cost a query to learn what we
        // already know.
        created_by: insertedReport.createdBy,
        created_by_name: owner?.name ?? null,
      });
    } catch (err) {
      // Log the real error server-side, but return a fixed generic message.
      // err.message here can carry a DB string, a file path, or an upstream
      // Gemini detail; every sibling route already returns a fixed 500, and the
      // JSON error-contract middleware (plans/003) exists for the same reason.
      req.log.error({ err }, "Report generation failed");

      // The extraction loop above may already have written frames into this
      // report's directory. If the transaction never committed there is no
      // report and no findings pointing at those files, so nothing will ever
      // serve them or clean them up — every failed request would leave another
      // directory behind on the 10GB mounted disk. Only safe while
      // reportPersisted is false: once the rows are committed the findings
      // reference these exact paths, and a later failure (generatePdf, the
      // pdfPath update) must leave them alone.
      if (!reportPersisted) {
        try {
          fs.rmSync(reportScreenshotsDir, { recursive: true, force: true });
        } catch (cleanupErr) {
          req.log.warn(
            { cleanupErr, reportScreenshotsDir },
            "could not remove screenshot directory for a failed report",
          );
        }
      }

      res.status(500).json({ error: "Failed to generate report" });
    } finally {
      try {
        fs.unlinkSync(tempVideoPath);
      } catch {
        // ignore
      }
    }
  }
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
      `attachment; filename="${downloadName}"`
    );
    fs.createReadStream(pdfPath).pipe(res);
  } catch (err) {
    req.log.error({ err }, "Failed to serve PDF");
    res.status(500).json({ error: "Failed to serve PDF" });
  }
});

// GET /api/reports/:reportId/screenshots/:filename
router.get("/:reportId/screenshots/:filename", async (req: Request, res: Response) => {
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
});

export default router;
