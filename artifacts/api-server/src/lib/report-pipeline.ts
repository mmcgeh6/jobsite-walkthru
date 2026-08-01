import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import {
  db,
  reportsTable,
  findingsTable,
  projectsTable,
  reportJobsTable,
  type ReportJobStage,
} from "@workspace/db";
import { analyzeVideo } from "./gemini";
import { getVideoDuration, extractFrame } from "./frame-extractor";
import { generatePdf } from "./pdf-generator";
import { loadReportDocument } from "./report-document";
import { pdfStorageFilename } from "./report-filenames";
import { SCREENSHOTS_DIR, PDFS_DIR } from "./storage-paths";
import { logger } from "./logger";

export interface PipelineInput {
  videoPath: string;
  mimeType: string;
  /** Only used as the Gemini display name, same as before. */
  originalFilename: string;
  /** Exactly one of these two is set, mirroring the /generate contract. */
  projectId: number | null;
  newProjectName: string | null;
  /** The PM whose session enqueued this. Null is a permanent legal state. */
  createdBy: number | null;
  /**
   * The job this is running for, stamped with the new report id INSIDE the same
   * transaction that creates the report.
   *
   * This is what makes "did this job already produce a report" a question the
   * database can answer. Recording it afterwards leaves a window where the
   * report is committed but the job still looks unstarted, and a restart landing
   * in that window makes the boot reconcile run the whole pipeline again: a
   * second report, a second Gemini bill, and for a new jobsite a second project
   * the PM cannot tell from the first. Raised by cross-model review.
   *
   * Optional so the pipeline can still be driven directly by a test.
   */
  jobId?: number;
  /** Reports progress so the PM sees something other than a spinner. */
  onStage?: (stage: ReportJobStage) => Promise<void> | void;
}

/**
 * Video in, report row out.
 *
 * This is the body that used to live inline in POST /reports/generate. It is
 * unchanged in substance: the same Gemini call, the same sequential frame
 * extraction, the same transaction, the same PDF written afterwards. What
 * changed is that nothing here talks to an HTTP request any more, so it can run
 * long after the PM has closed the tab.
 *
 * It does NOT delete the video. The runner owns that file's lifetime, because a
 * job that is going to be retried after a restart still needs it.
 */
export async function runReportPipeline(
  input: PipelineInput,
): Promise<{ reportId: number; projectName: string }> {
  // A per-report directory with a collision-proof name. The report id is not
  // known yet (the row is inserted after frame extraction), and Date.now() alone
  // can collide for two reports generated in the same millisecond, which would
  // point both reports' findings at the same file and defeat the ownership check
  // on the read path. A UUID cannot collide.
  const reportScreenshotsDir = path.join(
    SCREENSHOTS_DIR,
    `report_${randomUUID()}`,
  );

  // Gates the screenshot-directory cleanup below. Once the transaction commits,
  // the findings rows point at files in that directory and deleting it would
  // break a live report; before it commits, nothing references them and leaving
  // them behind orphans the whole directory.
  let reportPersisted = false;

  try {
    await input.onStage?.("analyzing");

    const geminiResult = await analyzeVideo({
      videoPath: input.videoPath,
      mimeType: input.mimeType,
      displayName: input.originalFilename,
    });

    const videoDuration = await getVideoDuration(input.videoPath);

    await input.onStage?.("extracting");

    if (!fs.existsSync(reportScreenshotsDir)) {
      fs.mkdirSync(reportScreenshotsDir, { recursive: true });
    }

    // Sequential, not Promise.all. Measured in production on the Standard plan:
    // one frame costs ~1467ms, and running four at once took 6973ms against
    // 5866ms one after another — parallel is 19% SLOWER, because a single ffmpeg
    // already saturates the CPU quota and the rest is context switching.
    // (os.cpus() reports 16 here, but that is the host, not the container's
    // cgroup limit; sizing concurrency from it would pick 16 and make this
    // worse.) The win from going async is giving the event loop back between
    // frames so health checks and other requests are served, not parallelism. A
    // for-of with await is the whole mechanism.
    const findingsWithScreenshots: Array<
      (typeof geminiResult.findings)[number] & { screenshotPath: string | null }
    > = [];
    for (const [idx, finding] of geminiResult.findings.entries()) {
      // Use the array index, not the model-supplied finding.id: the model can
      // repeat an id and silently overwrite another finding's frame. idx + 1
      // keeps the existing 1-based names (validated as /^frame_\d+\.jpg$/) and
      // matches findingOrder, which is also idx + 1.
      const screenshotFilename = `frame_${idx + 1}.jpg`;
      const screenshotPath = path.join(
        reportScreenshotsDir,
        screenshotFilename,
      );
      const result = await extractFrame(
        input.videoPath,
        finding.timestamp,
        screenshotPath,
        videoDuration,
      );
      findingsWithScreenshots.push({
        ...finding,
        screenshotPath: result.success ? screenshotPath : null,
      });
    }

    // One aggregate line per report, not one per finding: a 30-finding report
    // with no ffmpeg would otherwise bury the logs. A non-zero count here with a
    // healthy startup preflight points at bad timestamps; with a failed preflight
    // it points at the missing binary.
    const failedExtractions = findingsWithScreenshots.filter(
      (f) => f.screenshotPath === null,
    ).length;
    if (failedExtractions > 0) {
      logger.warn(
        { failedExtractions, totalFindings: findingsWithScreenshots.length },
        "Some findings have no screenshot",
      );
    }

    await input.onStage?.("rendering");

    // Write the report and its findings atomically. Without this, a failed
    // findings insert (a malformed finding hitting a notNull column is the
    // realistic trigger) leaves a committed report row with zero findings and a
    // null pdfPath that the list endpoint renders as a real report, with no
    // cleanup path. Every statement here MUST use tx, not db — a db call would
    // silently run outside the transaction and reintroduce the exact bug.
    //
    // Creating the project in here is what makes "New project" one user action
    // rather than two, and it is why the job row carries a name rather than a
    // project it created up front: a job that never succeeds leaves no project
    // behind that a PM could not tell apart from a real one. This transaction
    // opens only after Gemini and ffmpeg have finished, so it lasts
    // milliseconds; that is the entire orphan window.
    const { report: insertedReport, projectName } = await db.transaction(
      async (tx) => {
        let projectId = input.projectId;
        let resolvedProjectName = input.newProjectName ?? "";

        if (projectId === null) {
          const [created] = await tx
            .insert(projectsTable)
            .values({ name: resolvedProjectName })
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
            createdBy: input.createdBy,
          })
          .returning();

        // Drizzle's .values([]) throws on an empty array, and a walkthrough with
        // zero findings is a legitimate outcome (a fully-ready site). Guard it so
        // a clean report does not turn into a failure.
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

        // Same transaction as the report itself, deliberately. Either the report
        // exists AND the job points at it, or neither happened. Anything looser
        // reopens the duplicate-report window this exists to close.
        if (input.jobId !== undefined) {
          await tx
            .update(reportJobsTable)
            .set({ reportId: report.id, updatedAt: new Date() })
            .where(eq(reportJobsTable.id, input.jobId));
        }

        return { report, projectName: resolvedProjectName };
      },
    );
    reportPersisted = true;

    // Read back out of the database rather than mapping what is already in
    // memory here. That looks like a wasted SELECT and is the point: it is the
    // ONLY mapping from stored rows to a rendered PDF, shared with the
    // regeneration path the download route uses. Building a second mapping here
    // from geminiResult and findingsWithScreenshots would put two functions in
    // the codebase that have to agree for ever, and the day they drift a freshly
    // generated PDF and a regenerated one would silently disagree with nothing
    // able to catch it. One query against a pipeline that has already spent two
    // to ten minutes is not a cost worth reopening that for.
    const document = await loadReportDocument(insertedReport.id);
    if (!document) {
      // The transaction above committed this row moments ago and nothing deletes
      // reports, so this is unreachable. It is here because the alternative is a
      // non-null assertion that would turn the same impossible state into a
      // confusing TypeError inside the renderer.
      throw new Error(
        `report ${insertedReport.id} vanished between insert and PDF render`,
      );
    }

    const pdfFilename = pdfStorageFilename(insertedReport.id, projectName);
    const pdfPath = path.join(PDFS_DIR, pdfFilename);

    await generatePdf(document, pdfPath);

    // Deliberately outside the transaction above: generatePdf writes to the
    // filesystem and takes seconds, and holding a database transaction open
    // across it would pin a pool connection for the duration. The report and its
    // findings are already durable here; a failure updating pdfPath leaves it
    // null, which the list and detail endpoints already handle by omitting the
    // download link, and which the download route can now recover from by
    // rendering on demand.
    //
    // pdfRevision comes from the document rather than being written as a literal
    // 1. If an edit landed between the insert and this line, the file on disk is
    // that later revision and saying so is what stops the download route
    // rebuilding a PDF that is already current.
    await db
      .update(reportsTable)
      .set({ pdfPath, pdfRevision: document.revision })
      .where(eq(reportsTable.id, insertedReport.id));

    return { reportId: insertedReport.id, projectName };
  } catch (err) {
    // The extraction loop above may already have written frames into this
    // report's directory. If the transaction never committed there is no report
    // and no findings pointing at those files, so nothing will ever serve them or
    // clean them up, and every failure would leave another directory behind on
    // the 10GB mounted disk. Only safe while reportPersisted is false: once the
    // rows are committed the findings reference these exact paths, and a later
    // failure (generatePdf, the pdfPath update) must leave them alone.
    if (!reportPersisted) {
      try {
        fs.rmSync(reportScreenshotsDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        logger.warn(
          { cleanupErr, reportScreenshotsDir },
          "could not remove screenshot directory for a failed report",
        );
      }
    }
    throw err;
  }
}
