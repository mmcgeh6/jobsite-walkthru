import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import {
  db,
  reportsTable,
  findingsTable,
  findingFrameCandidatesTable,
  projectsTable,
  reportJobsTable,
  type ReportJobStage,
} from "@workspace/db";
import { analyzeVideo } from "./gemini";
import {
  getVideoDuration,
  getVideoCreationDate,
  extractFrame,
} from "./frame-extractor";
import { extractStrip, stripDirName, type StripFrame } from "./frame-strip";
import { STRIP_TTL_MS, EXTRACTION_BUDGET_MS } from "./frame-strip-retention";
import { resolveWalkthroughDate } from "./report-dates";
import { ensureFreshPdf } from "./ensure-fresh-pdf";
import { SCREENSHOTS_DIR } from "./storage-paths";
import { logger } from "./logger";

export interface PipelineInput {
  videoPath: string;
  mimeType: string;
  /**
   * Decides the MIME type declared for the upload when the phone attached no
   * label. Not cosmetic, and no longer the analysis provider's display name:
   * `gemini.ts` has why that stopped.
   */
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
  /**
   * Which RUN of that job this is, so the stamp below can refuse to land on
   * somebody else's.
   *
   * The job runner increments `attempts` inside the compare-and-swap that
   * takes the row, so the value is unique per run and acts as a token. This
   * stamp is the runner's fifth writer of a job row and was the last one still
   * matching on the id alone; the guard lives here rather than in the runner
   * because this is the only write that happens inside the report's own
   * transaction.
   *
   * What it prevents, found by review rather than by a failure: a run whose
   * heartbeat lapsed is requeued by the watchdog while its pipeline is still
   * going, and the unguarded stamp then wrote `report_id` onto the now-QUEUED
   * row. The claim gate filters on status alone, so the job was claimed again
   * and the entire pipeline re-ran over the same video: a second Gemini bill,
   * a second report, and the first one orphaned with nothing pointing at it.
   *
   * Undefined skips the guard, matching `jobId` being optional for tests.
   */
  jobAttempts?: number;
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
  //
  // THREE STATES, NOT A BOOLEAN, because there is a third answer and it used to
  // be silently filed under "nothing committed". A boolean set after the await
  // resolves makes the COMMIT itself the window: a save that lands on the
  // server and loses its acknowledgement (a reset connection, a failover, a
  // timeout on the round trip) rejects here, the flag stays false, and the
  // catch recursively removes the directory the just-committed findings point
  // at. The PM opens a real report with every picture gone, and a screenshot
  // cannot be regenerated once the runner has deleted the walkthrough.
  //
  // The distinction is deliberately NOT which error came back. Classifying the
  // error is the trap: a pg code proves the server spoke, a connection error
  // proves nothing, the ownership refusal thrown below rolls back carrying no
  // code at all, and drizzle wraps driver errors so a code lives on `.cause`.
  // Every one of those is a place to be subtly wrong about deleting client
  // media. The question asked instead is the one this code can answer exactly:
  // DID THE CALLBACK FINISH?
  //
  //   `no-rows`          the callback did not finish, so no COMMIT was ever
  //                      issued. Rolled back, by pg's ROLLBACK or by the
  //                      connection dying, which rolls back too. Delete.
  //   `outcome-unknown`  the callback finished and the transaction still
  //                      rejected, so the commit is all that was left and its
  //                      result is unknown. Keep, and let the orphan reclaimer
  //                      answer what this process cannot.
  //   `committed`        the rows exist and reference these exact paths.
  //
  // The safe branch needs no database probe on a connection that just failed,
  // because the fallback is already built: `orphan-artifact-sweep.ts` reclaims
  // a `report_<uuid>` directory that no surviving row points into, after
  // ORPHAN_GRACE_MS. If the commit did not land, nothing points into it and the
  // sweep collects it; if it did, the rows protect it. That is the correct
  // answer either way, reached an hour later instead of guessed at now.
  //
  // Known cost, stated rather than claimed away: a COMMIT the SERVER rejects
  // (a deferrable constraint, of which this schema has none) is a known
  // rollback read as unknown, so one failed report leaves a directory for the
  // sweep instead of deleting it at once. Megabytes, recoverable. The error in
  // the other direction is a client's jobsite screenshots, and is not.
  //
  // A HOLDER OBJECT rather than a bare `let`, and that is a type-checker fact
  // rather than a style choice. `outcome-unknown` is assigned from inside the
  // transaction callback, and control-flow analysis does not follow assignments
  // made inside a nested function: with a `let`, the compiler decides only
  // `no-rows` and `committed` can reach the catch and reports the branch that
  // handles the third state as an impossible comparison. Casting that away
  // would leave the compiler believing a live branch is dead. Narrowing on a
  // property resets across the intervening calls, so the type the catch reads
  // is the type the runtime actually has.
  const save: { state: "no-rows" | "outcome-unknown" | "committed" } = {
    state: "no-rows",
  };

  try {
    await input.onStage?.("analyzing");

    const geminiResult = await analyzeVideo({
      videoPath: input.videoPath,
      mimeType: input.mimeType,
      displayName: input.originalFilename,
    });

    const videoDuration = await getVideoDuration(input.videoPath);

    // Probed HERE, beside the duration, and emphatically not inside the
    // transaction below. That transaction opens only after Gemini and ffmpeg
    // have finished so it lasts milliseconds, and that short window is the
    // whole orphan argument (see its comment). Awaiting a subprocess with a
    // 15 second timeout while holding its row locks would throw that away.
    const filmedOn = await getVideoCreationDate(input.videoPath);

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
      (typeof geminiResult.findings)[number] & {
        screenshotPath: string | null;
        strip: StripFrame[];
      }
    > = [];
    const extractionStartedAt = Date.now();
    let stripsSkippedForBudget = 0;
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
      // extractFrame now pulls a short window around the timestamp and keeps
      // the sharpest frame in it, so this one call is doing more work than the
      // name suggests. It still writes to the same path and still answers the
      // same success/failure question, which is why nothing here changed.
      //
      // `result.candidates` carries the scored list and is DELIBERATELY
      // discarded. A frame gallery or picker is the feature that would want it,
      // and what that feature adds is a retention policy rather than a new
      // extraction path: stop deleting the losers, write a row per candidate.
      // Reading it here today would only invent a column nobody displays.
      const result = await extractFrame(
        input.videoPath,
        finding.timestamp,
        screenshotPath,
        videoDuration,
      );

      // THE ALTERNATE FRAMES, and three things about this block are deliberate.
      //
      // It runs only when the automatic pick SUCCEEDED. A finding with no
      // screenshot has no `frame_<n>.jpg` for a chosen frame to replace, so a
      // strip captured for it would sit on disk reachable by nothing until the
      // sweep. That is the leak this card exists partly to close.
      //
      // It is wrapped so that no failure here can fail a report. `extractStrip`
      // already promises never to reject, and this belt as well as braces is
      // cheap: the alternative is a whole report lost to a feature that is, by
      // design, optional per finding.
      //
      // And it is skipped once the extraction budget is spent. Without a bound
      // a wedged ffmpeg costs FFMPEG_TIMEOUT_MS per finding sequentially, and
      // adding a second pass doubles a worst case that was already 15 minutes
      // for a 30-finding report, on a runner whose concurrency is one. Findings
      // already extracted keep their strips; the rest simply have none, which
      // is a state the surface has to draw anyway.
      let strip: StripFrame[] = [];
      if (result.success) {
        if (Date.now() - extractionStartedAt < EXTRACTION_BUDGET_MS) {
          try {
            const captured = await extractStrip(
              input.videoPath,
              finding.timestamp,
              path.join(reportScreenshotsDir, stripDirName(idx + 1)),
              videoDuration,
            );
            strip = captured.frames;
          } catch (stripErr) {
            logger.debug(
              { stripErr, timestamp: finding.timestamp },
              "alternate frame capture threw; continuing without a strip",
            );
          }
        } else {
          stripsSkippedForBudget += 1;
        }
      }

      findingsWithScreenshots.push({
        ...finding,
        screenshotPath: result.success ? screenshotPath : null,
        strip,
      });
    }

    if (stripsSkippedForBudget > 0) {
      logger.warn(
        {
          stripsSkippedForBudget,
          totalFindings: geminiResult.findings.length,
          budgetMs: EXTRACTION_BUDGET_MS,
        },
        "extraction budget spent; some findings have no alternate frames",
      );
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
            // The file first, then the narration, then nothing. Card 86bb8wxjp.
            //
            // The video's own metadata beats what the PM said out loud because
            // it is there whether or not anybody remembered to say a date, and
            // a walkthrough is filmed days before it is uploaded. When the file
            // does not carry one this is exactly the behaviour that shipped
            // before: whatever Gemini transcribed, and null when it heard
            // nothing. Never the upload date, which is the one wrong answer
            // that looks right.
            //
            // Written in display form because the column is free text printed
            // verbatim onto the PDF, and a narrated date reads that way too.
            walkthroughDate: resolveWalkthroughDate(
              filmedOn,
              geminiResult.walkthrough_date,
            ),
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
          const insertedFindings = await tx
            .insert(findingsTable)
            .values(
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
                // Written here, not defaulted in the schema, and this is the half
                // of card 86bb0vk99 that is easy to forget: without it every
                // finding this pipeline writes from now on is ALSO null, and the
                // column stops distinguishing "written by Gemini" from "written
                // before anyone was tracking". It would still look correct in the
                // only place anyone would check, which is a manual finding
                // correctly reading 'manual'. Caught by cross-model review of the
                // design.
                source: "ai" as const,
              })),
            )
            // The ids, which the alternate frames below key on. Returned rather
            // than re-selected: a select would be a second round trip inside
            // the transaction whose shortness is the entire orphan argument
            // above.
            .returning({
              id: findingsTable.id,
              findingOrder: findingsTable.findingOrder,
            });

          // MAPPED BY finding_order, never by array position. Postgres does not
          // promise RETURNING comes back in the order the rows were supplied,
          // and the failure if it does not is silent and total: every strip
          // attached to the wrong finding, every offset describing a moment
          // that finding was not narrated at, and nothing that would ever
          // notice. The column is unique per report, which is what makes it a
          // key rather than a hint.
          const idByOrder = new Map(
            insertedFindings.map((f) => [f.findingOrder, f.id]),
          );

          // ONE expiry for the whole report, read once. Inside the map the
          // clock is read per row, so a report's frames get a spread of
          // expiries and a strip half-vanishes on the pass that crosses it.
          // Today they land in the same millisecond and the difference is
          // invisible; that is luck, not a property.
          const stripExpiresAt = new Date(Date.now() + STRIP_TTL_MS);

          const candidateRows = findingsWithScreenshots.flatMap((f, idx) => {
            const findingId = idByOrder.get(idx + 1);
            if (findingId === undefined) return [];
            return f.strip.map((frame) => ({
              findingId,
              frameIndex: frame.frameIndex,
              path: frame.path,
              thumbPath: frame.thumbPath,
              offsetMs: frame.offsetMs,
              expiresAt: stripExpiresAt,
            }));
          });

          // Same transaction as the findings they belong to. A row pointing at a
          // finding that was rolled back is a pointer to nothing; a strip on
          // disk with no row is reclaimed by the sweep, which is the direction
          // that fails safely.
          if (candidateRows.length > 0) {
            await tx.insert(findingFrameCandidatesTable).values(candidateRows);
          }
        }

        // Same transaction as the report itself, deliberately. Either the report
        // exists AND the job points at it, or neither happened. Anything looser
        // reopens the duplicate-report window this exists to close.
        if (input.jobId !== undefined) {
          const stamped = await tx
            .update(reportJobsTable)
            .set({ reportId: report.id, updatedAt: new Date() })
            .where(
              input.jobAttempts === undefined
                ? eq(reportJobsTable.id, input.jobId)
                : and(
                    eq(reportJobsTable.id, input.jobId),
                    eq(reportJobsTable.status, "running"),
                    eq(reportJobsTable.attempts, input.jobAttempts),
                  ),
            )
            .returning({ id: reportJobsTable.id });

          // THROW, do not return. Returning from inside a drizzle transaction
          // COMMITS it, so a quiet exit here would leave the report and its
          // findings committed with no job pointing at them: an orphan the PM
          // can never reach and nothing will ever clean up. Throwing rolls the
          // whole thing back, which is the correct outcome for a run that has
          // lost its row: the work is discarded, the job is already queued for
          // another attempt, and the runner's finalise catch keeps the video.
          if (stamped.length !== 1) {
            throw new Error(
              "this run no longer owns its job row; discarding the report it produced",
            );
          }
        }

        // THE LAST STATEMENT INSIDE THE CALLBACK, and the position is the whole
        // mechanism. Everything above either succeeded or is being rolled back;
        // from here the only thing left is the COMMIT drizzle issues when this
        // returns, so this is the exact point where "nothing landed" stops
        // being knowable. Hoisting it above the await would read every ordinary
        // failure in this callback (a constraint violation, the ownership
        // refusal) as unknown and leak a directory per failed report; leaving
        // it below the await is the defect this replaces.
        save.state = "outcome-unknown";
        return { report, projectName: resolvedProjectName };
      },
    );
    save.state = "committed";

    // The same call the download route makes, rather than a render of its own.
    //
    // This used to load the document and call generatePdf inline, writing
    // straight to the final path. That made the pipeline a SECOND unsynchronised
    // writer of the same file and the same two columns: pdfStorageFilename is
    // deterministic, so a download landing while this render was in progress
    // computed the identical path, took part in none of the single-flight, and
    // streamed whatever bytes had been written so far. Reachable, because the
    // job exposes its report_id while it is still running. Found by the
    // concurrency review.
    //
    // Going through ensureFreshPdf leaves exactly one renderer in the codebase:
    // one mapping from rows to a document, one temp-file-then-rename, one
    // concurrency limit, one containment check.
    //
    // It deliberately does not throw on a render failure. A report whose PDF
    // could not be written is now a report you can still open and still
    // download later, instead of a failed job with a committed report behind
    // it, because the download route rebuilds on demand.
    await ensureFreshPdf(insertedReport.id);

    return { reportId: insertedReport.id, projectName };
  } catch (err) {
    // The extraction loop above may already have written frames into this
    // report's directory. If the transaction never committed there is no report
    // and no findings pointing at those files, so nothing will ever serve them or
    // clean them up, and every failure would leave another directory behind on
    // the 10GB mounted disk. Only safe on `no-rows`: once the rows are committed
    // the findings reference these exact paths, and a later failure (generatePdf,
    // the pdfPath update) must leave them alone. `outcome-unknown` is the case
    // that must NOT delete and is not the same as committed, which is why the
    // condition names one state rather than negating another.
    if (save.state === "no-rows") {
      try {
        fs.rmSync(reportScreenshotsDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        logger.warn(
          { cleanupErr, reportScreenshotsDir },
          "could not remove screenshot directory for a failed report",
        );
      }
    } else if (save.state === "outcome-unknown") {
      // Not a cleanup failure, so it is not warned as one. This says the report
      // may or may not exist and its pictures were deliberately left where they
      // are, which is the fact an operator needs when they find a directory the
      // sweep has not reached yet, or a report whose row is there. Nothing else
      // in the logs distinguishes it from an ordinary failed generation.
      logger.warn(
        { reportScreenshotsDir },
        "the report save may have committed and lost its acknowledgement; keeping its screenshots for the orphan sweep to judge",
      );
    }
    throw err;
  }
}
