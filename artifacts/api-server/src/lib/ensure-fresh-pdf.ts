import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { db, reportsTable, projectsTable } from "@workspace/db";
import { generatePdf } from "./pdf-generator";
import { loadReportDocument } from "./report-document";
import { pdfStorageFilename } from "./report-filenames";
import { PDFS_DIR } from "./storage-paths";
import { logger } from "./logger";

/**
 * Regenerations currently running, keyed by report id.
 *
 * Two people downloading the same stale report at the same moment would
 * otherwise both start a render and both write the same path, and the loser
 * hands a general contractor a half-written PDF. The map collapses them onto
 * one render whose result they share.
 *
 * IN-PROCESS ONLY, and that is correct exactly while the API runs as a single
 * Render instance, which it does today. Scaling to two instances silently
 * removes this guarantee, because each process gets its own Map. What still
 * holds at that point is the atomic rename below: two instances would waste
 * work rendering the same report twice, but neither would ever serve a
 * partially written file. If you are here because you just scaled out, that is
 * the property you are relying on, and a Postgres advisory lock keyed on the
 * report id is the fix.
 */
const inFlight = new Map<number, Promise<string | null>>();

interface ReportPdfState {
  pdfPath: string | null;
  pdfRevision: number | null;
  revision: number;
  projectName: string;
}

async function readPdfState(reportId: number): Promise<ReportPdfState | null> {
  const [row] = await db
    .select({
      pdfPath: reportsTable.pdfPath,
      pdfRevision: reportsTable.pdfRevision,
      revision: reportsTable.revision,
      projectName: projectsTable.name,
    })
    .from(reportsTable)
    .innerJoin(projectsTable, eq(reportsTable.projectId, projectsTable.id))
    .where(eq(reportsTable.id, reportId));

  return row ?? null;
}

/**
 * Is the file on disk the one the current rows would produce?
 *
 * All three conditions matter and none implies another. pdfRevision matching
 * revision says the content has not changed since the render; pdfPath being set
 * says a render has happened at all; and existsSync says the file survived,
 * which it has not when a report was created before the mounted disk existed or
 * someone cleaned up by hand.
 */
function isFresh(state: ReportPdfState): state is ReportPdfState & {
  pdfPath: string;
} {
  return (
    state.pdfPath !== null &&
    state.pdfRevision === state.revision &&
    fs.existsSync(state.pdfPath)
  );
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

  const document = await loadReportDocument(reportId);
  if (!document) return null;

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
    await generatePdf(document, tempPath);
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
  await db
    .update(reportsTable)
    .set({ pdfPath: targetPath, pdfRevision: document.revision })
    .where(eq(reportsTable.id, reportId));

  return targetPath;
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
  const state = await readPdfState(reportId);
  if (!state) return null;

  // Cheap path first, outside the lock: one query and one stat. Without this,
  // every download of every report would queue behind any regeneration of the
  // same report, including the overwhelmingly common case where there is
  // nothing to regenerate.
  if (isFresh(state)) return state.pdfPath;

  const running = inFlight.get(reportId);
  if (running) return running;

  const work = (async (): Promise<string | null> => {
    // Re-read inside the lock. Between the check above and getting here another
    // request may have finished the very render this one was about to start,
    // and rendering again would be pure waste on a request a PM is waiting on.
    const current = await readPdfState(reportId);
    if (!current) return null;
    if (isFresh(current)) return current.pdfPath;

    try {
      return await regenerate(reportId, current);
    } catch (err) {
      // Falling back to the stale file, on purpose.
      //
      // Before this feature the download route served whatever was on disk and
      // never failed for content reasons. Turning a rendering problem into a
      // 404 would be a real availability regression for a client deliverable,
      // and the reader is not left guessing: the revision printed on that file
      // tells them exactly which revision they are holding. That is the second
      // job of the revision line, and the reason it is worth printing even when
      // it is 1.
      //
      // Logged at error, not warn: a report that cannot be rendered is
      // something to go and look at, even though the request succeeds.
      logger.error(
        { err, reportId, storedPath: current.pdfPath },
        "could not regenerate report PDF; serving the stale file if one exists",
      );
      if (current.pdfPath && fs.existsSync(current.pdfPath)) {
        return current.pdfPath;
      }
      return null;
    }
  })();

  inFlight.set(reportId, work);
  try {
    return await work;
  } finally {
    // finally, not after the await: an unexpected throw that escaped the catch
    // above would otherwise leave a settled promise in the map for ever, and
    // every future download of that report would return the same rejection
    // without ever trying again.
    inFlight.delete(reportId);
  }
}
