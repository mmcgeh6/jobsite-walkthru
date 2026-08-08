import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { db, reportsTable, projectsTable } from "@workspace/db";
import { generatePdf } from "./pdf-generator";
import { loadReportDocument } from "./report-document";
import { pdfStorageFilename } from "./report-filenames";
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";
import { PDFS_DIR } from "./storage-paths";
import { logger } from "./logger";

/**
 * Renders currently running, keyed by report id.
 *
 * Two people downloading the same stale report at the same moment would
 * otherwise both start a render and both write the same path, and the loser
 * hands a general contractor a half-written PDF.
 *
 * The key is the report id and NOT the revision, which matters: a waiter must
 * never simply adopt the in-flight result, because that render may be of an
 * older revision than the waiter has already observed. See ensureFreshPdf.
 *
 * IN-PROCESS ONLY, and that is correct exactly while the API runs as a single
 * Render instance, which it does today. Scaling to two instances silently
 * removes this guarantee, because each process gets its own Map. What still
 * holds at that point is the atomic rename below: two instances would waste
 * work rendering the same report twice, but neither would ever serve a
 * partially written file. If you are here because you just scaled out, that is
 * the property you are relying on, and a Postgres advisory lock keyed on the
 * report id is the fix.
 *
 * TWO PROCESSES ALSO EXIST FOR A FEW MINUTES OF EVERY DEPLOY, and both reviews
 * of card 86bbat1q6 raised the same question about it, because
 * `pdf_layout_version` is a claim about which build drew the file. The answer
 * is worth writing down, because it is not the answer either review assumed.
 *
 * TWO BUILDS THAT BOTH KNOW THE COLUMN CANNOT PRODUCE AN INCONSISTENT ROW, and
 * that is every deploy from this one onwards. Each render stamps the digest of
 * the build that did the drawing, in the same statement as the path, so
 * whichever of the two renames last also writes the digest matching the bytes it
 * left behind. The row stays truthful; the loser's work is wasted, which is the
 * cost already described above, and `isFresh` correctly rebuilds afterwards if
 * the surviving digest is not this build's.
 *
 * The exception is exactly ONE transition in each direction: this deploy, where
 * the outgoing image predates the column, and a rollback back across it. That
 * image writes `pdf_path` and `pdf_revision` and leaves the layout version
 * whatever the newer image last wrote, so an old render landing after a new one
 * leaves old bytes under a new stamp, which `isFresh` then trusts.
 *
 * Its size, in that one window:
 *
 *  - The pre-column image renders only a report IT considers stale, which is
 *    one whose CONTENT moved and which nobody has downloaded since. The freshly
 *    invalidated population is invisible to it, so this is not a queue of work.
 *  - Both processes have to be asked for the SAME report inside the overlap,
 *    with the old render finishing second.
 *  - The result is one report serving the previous rendering, which is the state
 *    every report was already in before this card. It clears on that report's
 *    next content edit, or on the next renderer change after that.
 *
 * So the guard a reviewer reaches for here, a conditional commit that refuses a
 * late write, would be machinery aimed at a case that stops existing the moment
 * this ships, and it cannot help during the one window that matters because the
 * damaging writer is the image that predates it. Closing THAT window properly
 * means checking the FILE rather than the row: a digest of the rendered bytes,
 * re-read on every download of a multi-megabyte deliverable. Not worth it for
 * one deploy of exposure to an outcome that clears itself.
 *
 * Revisit all of this if the API ever runs on more than one instance, where the
 * wasted-render case stops being a deploy window and becomes always.
 */
const inFlight = new Map<number, Promise<string | null>>();

/**
 * How many times ensureFreshPdf will re-evaluate before giving up and serving
 * whatever is on disk.
 *
 * Bounded because each pass renders the revision it observed and `revision`
 * only ever increases, so a pass that loses the race loses to a NEWER render
 * and no caller can be starved forever by one editor. The cap is the backstop
 * for a pathological edit storm, where serving a slightly older but correctly
 * labelled document is the right answer anyway.
 */
const MAX_RENDER_ATTEMPTS = 3;

/**
 * Renders happening across ALL reports, so one burst cannot take the process
 * down.
 *
 * The single-flight map above collapses duplicate work for one report and does
 * nothing across reports. pdfkit is synchronous CPU work on the same event loop
 * that serves health checks, so an authenticated user asking for twenty stale
 * reports at once would start twenty renders and stall everything else. Two at
 * a time keeps the loop responsive while still overlapping the file I/O.
 */
const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
const renderQueue: Array<() => void> = [];

async function withRenderSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeRenders >= MAX_CONCURRENT_RENDERS) {
    await new Promise<void>((resolve) => renderQueue.push(resolve));
  }
  activeRenders += 1;
  try {
    return await work();
  } finally {
    activeRenders -= 1;
    renderQueue.shift()?.();
  }
}

/**
 * Is any report currently being rendered, or waiting for a slot?
 *
 * Exists for one caller: the Dropbox sweeper, which renders on a timer that no
 * human is waiting on. Everything above this line assumes a render was asked for
 * by somebody staring at a spinner, and the two caps are sized for that. The
 * sweeper breaks the assumption, so it has to yield.
 *
 * The cap is global and it is 2, and pdfkit is synchronous CPU work on the event
 * loop that also serves health checks. A sweep that renders while a PM is
 * downloading takes a slot that PM's next request would have used, and on a
 * jobsite cellular connection that is latency a person feels, for a push nobody
 * is waiting on. Skipping costs at most one tick.
 *
 * Deliberately `> 0` rather than `>= MAX_CONCURRENT_RENDERS`. Waiting until the
 * pool is saturated would still put the sweeper's render alongside a person's,
 * and the point is to stay out of the way entirely, not to avoid queueing.
 * `renderQueue.length` is in here too: a queued waiter means the pool was
 * saturated a moment ago and the next free slot is already owed to someone.
 *
 * The cost, stated because it is real: a process rendering continuously would
 * starve the sweeper. The sweeper's own ceiling bounds how bad that gets, since
 * a report reaching it is delivered on the first quiet tick, and at a 30 second
 * tick against a 10 minute ceiling there are twenty chances to find one. A
 * deployment where this genuinely starves is one where PDF rendering is the
 * bottleneck, and that is a different problem with a different fix.
 */
export function isRenderInFlight(): boolean {
  return activeRenders > 0 || renderQueue.length > 0;
}

interface ReportPdfState {
  pdfPath: string | null;
  pdfRevision: number | null;
  pdfLayoutVersion: string | null;
  revision: number;
  projectName: string;
}

async function readPdfState(reportId: number): Promise<ReportPdfState | null> {
  const [row] = await db
    .select({
      pdfPath: reportsTable.pdfPath,
      pdfRevision: reportsTable.pdfRevision,
      pdfLayoutVersion: reportsTable.pdfLayoutVersion,
      revision: reportsTable.revision,
      projectName: projectsTable.name,
    })
    .from(reportsTable)
    .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
    .where(eq(reportsTable.id, reportId));

  return row ?? null;
}

/**
 * Is the file on disk the one THIS BUILD would produce from the current rows?
 *
 * All four conditions matter and none implies another. pdfPath being set says a
 * render has happened at all; pdfRevision matching revision says the content
 * has not changed since; pdfLayoutVersion matching says the renderer has not
 * changed since; and existsSync says the file survived, which it has not when a
 * report was created before the mounted disk existed or someone cleaned up by
 * hand.
 *
 * The layout condition is the one that was missing, and its absence was not
 * theoretical. Content and renderer are independent axes, so a report nobody
 * has edited holds a matching pdfRevision across any number of deploys, and
 * four releases in a row changed how a document is drawn without changing a
 * single stored file. Each was repaired afterwards by hand.
 *
 * `!==` against the constant, never a comparison that treats null as a special
 * case. A row rendered before this column existed is null, a row rendered by
 * the old image during a deploy window is null, and both mean the same thing:
 * built by a renderer this process cannot vouch for. Rebuilding is the only
 * answer to that, and it costs one render.
 */
function isFresh(state: ReportPdfState): state is ReportPdfState & {
  pdfPath: string;
} {
  return (
    state.pdfPath !== null &&
    state.pdfRevision === state.revision &&
    state.pdfLayoutVersion === PDF_LAYOUT_VERSION &&
    fs.existsSync(state.pdfPath)
  );
}

/**
 * Refuse to write anywhere but the PDF directory.
 *
 * pdfPath is read straight out of the database and used as a rename target, so
 * a value pointing elsewhere would be an arbitrary file write. Nothing can
 * produce one today: the column is only ever written by this file and by the
 * pipeline, both as `path.join(PDFS_DIR, pdfStorageFilename(...))`, and
 * slugifyProjectName strips everything outside [a-zA-Z0-9-_ ] so neither `/`
 * nor `..` survives into a filename.
 *
 * It is asserted anyway because that safety is a property of a slug function
 * two modules away, not of this one. The next writer of that column (a data
 * import, a backfill, the Dropbox sync in Epic 6) inherits the guarantee only
 * if something here checks. Raised by the security review.
 */
function assertInsidePdfsDir(candidate: string): void {
  const resolved = path.resolve(candidate);
  const root = path.resolve(PDFS_DIR);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`refusing to write a report PDF outside ${root}`);
  }
}

async function regenerate(
  reportId: number,
  state: ReportPdfState,
): Promise<string | null> {
  // Keep writing to the path already recorded. Recomputing it would move the
  // file every time someone renames a jobsite, leaving the old one orphaned on
  // a 10GB disk with nothing referencing it. The pretty name a browser saves
  // the download as is computed per request from the CURRENT project name, so
  // renaming still shows up where a person sees it.
  const targetPath =
    state.pdfPath ??
    path.join(PDFS_DIR, pdfStorageFilename(reportId, state.projectName));
  assertInsidePdfsDir(targetPath);

  const document = await loadReportDocument(reportId);
  if (!document) return null;

  // A screenshot whose row still names a file that is gone.
  //
  // generatePdf silently omits the image in that case, so the render SUCCEEDS
  // and produces a document strictly worse than the one already on disk, which
  // the rename below then destroys. The stale-file fallback in ensureFreshPdf
  // only fires on a throw, so nothing would notice. Found by the migration
  // review, which is also why 0007 no longer marks every existing PDF stale.
  //
  // Logged rather than refused: refusing would mean an edit could never reach
  // the PDF of a report whose frames were cleaned up, which is a worse failure
  // than a document missing an image it cannot get back either way.
  const missingScreenshots = document.findings.filter(
    (finding) =>
      finding.screenshotPath !== null && !fs.existsSync(finding.screenshotPath),
  );
  if (missingScreenshots.length > 0) {
    logger.error(
      {
        reportId,
        missingScreenshots: missingScreenshots.length,
        totalFindings: document.findings.length,
      },
      "rendering a report PDF without screenshots whose files are missing; the new file will have fewer images than the one it replaces",
    );
  }

  // Render beside the target, never onto it. pdfkit streams over seconds, so
  // writing in place means every download during that window gets whatever
  // bytes have landed so far. The UUID keeps two renders of the same report
  // from sharing a temp file; rename is atomic within a filesystem, and staying
  // in the same directory is what guarantees they are one.
  const tempPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${randomUUID()}.tmp`,
  );

  try {
    await withRenderSlot(() => generatePdf(document, tempPath));
    await fs.promises.rename(tempPath, targetPath);
  } catch (err) {
    try {
      await fs.promises.unlink(tempPath);
    } catch {
      // Nothing to clean up, or we cannot. Either way the failure that matters
      // is the one being rethrown by the caller's catch.
    }
    throw err;
  }

  // Written only after the rename. Recording the revision first would leave a
  // report marked as freshly rendered while the file on disk is still the old
  // one, which is the exact failure this column exists to make impossible.
  //
  // document.revision, not a re-read of the current revision. Stamping the
  // current value would be a genuine lost update: an edit landing during the
  // render would be recorded as though it had been rendered. Writing the
  // revision that actually went into the file leaves pdf_revision below
  // revision, which correctly marks it stale and rebuilds on the next request.
  //
  // PDF_LAYOUT_VERSION needs no equivalent care, and the difference is worth
  // naming rather than leaving as an inconsistency. `revision` is a database
  // value that another request can move while pdfkit is streaming; the layout
  // version is a compile-time constant of the process that just did the
  // drawing, so the file on disk was produced by this build by construction.
  // The one deploy that could make it wrong replaces the process.
  await db
    .update(reportsTable)
    .set({
      pdfPath: targetPath,
      pdfRevision: document.revision,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
    })
    .where(eq(reportsTable.id, reportId));

  return targetPath;
}

/**
 * One render attempt, with the stale-file fallback around it.
 *
 * Split out of ensureFreshPdf so the promise stored in the in-flight map is
 * exactly the unit of work a waiter needs to wait for.
 */
async function renderOnce(reportId: number): Promise<string | null> {
  // Re-read before rendering. Between the caller's check and getting here,
  // another request may have finished the very render this one was about to
  // start, and rendering again would be pure waste on a request a PM is
  // waiting on.
  const current = await readPdfState(reportId);
  if (!current) return null;
  if (isFresh(current)) return current.pdfPath;

  try {
    return await regenerate(reportId, current);
  } catch (err) {
    // Falling back to the stale file, on purpose.
    //
    // Before this feature the download route served whatever was on disk and
    // never failed for content reasons. Turning a rendering problem into a 404
    // would be a real availability regression for a client deliverable, and
    // the reader is not left guessing: the revision printed on that file tells
    // them exactly which revision they are holding. That is the second job of
    // the revision line, and the reason it is worth printing even when it is 1.
    //
    // Logged at error, not warn: a report that cannot be rendered is something
    // to go and look at, even though the request succeeds.
    //
    // Which AXIS was stale is in the log because the two are not equally
    // visible to the person holding the file, and the review is right that this
    // matters more since the layout version exists. A content-stale fallback
    // announces itself: the revision line on the page is lower than the one the
    // app shows. A layout-stale fallback prints a revision line that matches
    // perfectly and is drawn by a renderer that has been replaced, so there is
    // nothing on the page to notice. This line is the only place it surfaces.
    logger.error(
      {
        err,
        reportId,
        storedPath: current.pdfPath,
        revisionStale: current.pdfRevision !== current.revision,
        layoutStale: current.pdfLayoutVersion !== PDF_LAYOUT_VERSION,
      },
      "could not regenerate report PDF; serving the stale file if one exists",
    );
    if (current.pdfPath && fs.existsSync(current.pdfPath)) {
      return current.pdfPath;
    }
    return null;
  }
}

/**
 * Return the path to a PDF for this report that matches what the app shows,
 * rendering one first if the stored file is stale, missing or was never built.
 *
 * Null means there is nothing servable: no such report, or a render failed with
 * no previous file to fall back on.
 *
 * Regenerating here rather than when the report is edited is the deliberate
 * shape of this feature. An edit stays instant on a jobsite cellular
 * connection, a PM correcting five fields pays for one render instead of five,
 * and a full disk can never stop someone saving a text correction.
 *
 * Epic 6 should call this before pushing a report to Dropbox, for the same
 * reason the download route does.
 */
export async function ensureFreshPdf(reportId: number): Promise<string | null> {
  for (let attempt = 0; attempt < MAX_RENDER_ATTEMPTS; attempt++) {
    const state = await readPdfState(reportId);
    if (!state) return null;

    // Cheap path first, outside the lock: one query and one stat. Without this,
    // every download of every report would queue behind any regeneration of the
    // same report, including the overwhelmingly common case where there is
    // nothing to regenerate.
    if (isFresh(state)) return state.pdfPath;

    const running = inFlight.get(reportId);
    if (running) {
      // Wait for it, and then LOOP rather than adopting its result.
      //
      // This is the whole reason ensureFreshPdf is a loop. The map is keyed on
      // report id alone, so the render in flight may be of an older revision
      // than the one just read. Returning `running` handed that older document
      // to a caller who had already observed the newer one, and a single PM
      // could reach it without trying: click Download (pdfkit starts, takes
      // seconds), spot a typo, save the fix, click Download again. The second
      // download returned the un-fixed PDF, stamped with the old revision, with
      // nothing raised anywhere. Found by the concurrency review.
      //
      // The rejection is swallowed because the outcome of someone else's render
      // is not this caller's error to report: re-reading the state below tells
      // us whether it helped, and the fallback for our own failure is in
      // renderOnce. Without this, one connection blip would 500 every
      // concurrent download of that report instead of one.
      await running.catch(() => {});
      continue;
    }

    // Declared first so the finally callback can compare against it. It only
    // ever runs after this assignment, since the callback is queued when the
    // render settles.
    let tracked: Promise<string | null>;
    tracked = renderOnce(reportId).finally(() => {
      // Guarded rather than an unconditional delete: clearing the map without
      // checking could remove a newer entry. It also has to happen BEFORE
      // `tracked` settles, which .finally guarantees, so a waiter that resumes
      // above finds an empty slot and can start its own render instead of
      // re-awaiting a promise that is already done.
      if (inFlight.get(reportId) === tracked) inFlight.delete(reportId);
    });
    inFlight.set(reportId, tracked);
    return await tracked;
  }

  // Every attempt lost a race, which takes a sustained edit storm. Serve
  // whatever is on disk rather than failing the download; it is correctly
  // labelled with its own revision, which is exactly the case that line exists
  // for.
  const settled = await readPdfState(reportId);
  if (settled?.pdfPath && fs.existsSync(settled.pdfPath)) {
    logger.warn(
      { reportId, attempts: MAX_RENDER_ATTEMPTS },
      "gave up re-rendering a report that keeps being edited; serving the last rendered file",
    );
    return settled.pdfPath;
  }
  return null;
}
