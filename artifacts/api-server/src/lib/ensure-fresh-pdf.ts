import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { db, reportsTable, projectsTable } from "@workspace/db";
import { generatePdf, type RenderOutcome } from "./pdf-generator";
import { loadReportDocument } from "./report-document";
import { pdfStorageFilename } from "./report-filenames";
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";
import { PDFS_DIR } from "./storage-paths";
import { containedIn } from "./report-artifacts";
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
 * Two processes of the SAME build are harmless here. Both stamp the same digest
 * for the same revision, so whichever renames last and whichever updates last,
 * the row describes the bytes on disk. The loser's work is wasted, which is the
 * cost already described above, and nothing lies.
 *
 * TWO DIFFERENT BUILDS CAN LEAVE A ROW THAT LIES, and the reason is that
 * `regenerate` renames the file and updates the row in two separate awaits. The
 * two orderings are independent, so with builds X and Y both rendering one
 * report: X renames, Y renames, Y updates, X updates. Disk holds Y's bytes, the
 * row claims X's digest. If X is the build that survives the deploy, the freshness check
 * reads its own digest and never rebuilds.
 *
 * An earlier version of this comment claimed two column-aware builds could not
 * produce that, and used the claim to dismiss a conditional-commit guard. It was
 * wrong, and the review caught it. What is true is narrower: the row can only
 * lie while two DIFFERENT builds are rendering the same report at the same
 * moment, which is a deploy overlap, and only one that changes the digest.
 *
 * The pre-column case, which is this deploy and a rollback across it, is the
 * same shape with one extra edge: the outgoing image does not write the column
 * at all, so it leaves whatever the newer image last wrote rather than its own
 * value. It also renders far less than one might fear, since it only considers a
 * report stale when the CONTENT moved, and the freshly invalidated population is
 * invisible to it.
 *
 * Its size, and why it is accepted rather than closed:
 *
 *  - It needs the SAME report rendered by two builds inside a window measured in
 *    minutes, a handful of times a week, and only on a renderer change.
 *  - The result is one report serving the previous rendering, which is the state
 *    every report was already in before this card. It clears on that report's
 *    next content edit, or on the next renderer change after that.
 *  - A conditional commit does not fix it. The damaging write is a legitimate
 *    render by a legitimate build; there is no stale value for it to lose to,
 *    and during the pre-column window the damaging writer is an image this
 *    branch cannot change.
 *  - What WOULD fix it is checking the FILE rather than the row: a digest of the
 *    rendered bytes, re-read on every download of a multi-megabyte deliverable.
 *    That is a permanent per-download cost to defend a few minutes per deploy
 *    against an outcome that clears itself.
 *
 * Revisit if the API ever runs on more than one instance. The wasted-render case
 * becomes constant there, and a Postgres advisory lock held across the render,
 * the rename AND the update is the fix for both problems at once.
 */
// The value type carries the yield sentinel because a timer-driven caller can
// register an attempt that stands aside instead of rendering. A waiter never
// adopts this promise's VALUE, only its settlement (see the loop below), so a
// yielded entry costs a waiter one microtask and nothing else.
const inFlight = new Map<number, Promise<EnsureFreshPdfOutcome>>();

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
 * reports at once would start twenty renders and stall everything else.
 *
 * WHAT THE CAP ACTUALLY BOUNDS IS QUEUE DEPTH, not how long the loop is blocked.
 * This used to say two at a time "keeps the loop responsive", and the
 * performance review measured that it does not: one render is a single
 * uninterrupted synchronous block, so two of them serialise rather than
 * interleave, and each freezes `/healthz` for its whole duration. Measured on
 * this machine at 88ms for a ten-finding report and 184ms with twenty-five
 * findings and photographs, which is why nothing is wrong today.
 *
 * The reason it still matters: invalidation is lazy, so a renderer change costs
 * one render per report on that report's next download, spread across whenever
 * people download.
 *
 * THE BATCH CALLER THIS USED TO CALL HYPOTHETICAL HAS LANDED. It said "there is
 * no caller that renders in a batch. If one ever lands, a 'download everything'
 * endpoint or a sweeper doing more than one report per tick...", and the second
 * of those is now `runDropboxSyncTick`, which walks up to
 * `SYNC_MAX_ATTEMPTS_PER_TICK` reports rather than one. What that comment then
 * said still holds and is the point: lowering this number would not save the
 * event loop, because the cost is uninterrupted synchronous blocks and the cap
 * bounds queue depth rather than block length. Moving the render onto a worker
 * thread is what would.
 *
 * What the sweeper's walk changes is how many of those blocks one tick can
 * contain, up to three rather than one, at the measured 88 to 184ms each. It
 * cannot raise CONCURRENCY, because its attempts are awaited one after another,
 * so this cap is untouched. The figures above were taken against one render per
 * tick and are the right ones to multiply.
 */
// Exported for `db-health.test.ts`, which derives the health probe's floor
// from this number and the per-render measurements above rather than
// restating them. Raising either there without re-deriving that bound is what
// the import is there to make fail.
export const MAX_CONCURRENT_RENDERS = 2;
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
 * What a caller gets back when it asked to stand aside and a render was needed.
 *
 * A symbol rather than null or a thrown error, and both alternatives were
 * considered. `null` already means "there is nothing servable here", which the
 * download route turns into a 404; conflating the two would answer a person's
 * download with a missing report because a timer happened to be running. A
 * throw would be swallowed by the stale-file fallback in `renderOnce`, which
 * exists to keep a download working when a render fails, and a yield is not a
 * failure.
 */
export const RENDER_YIELDED: unique symbol = Symbol("render yielded");

/**
 * Everything `ensureFreshPdf` can answer. The sentinel is only reachable by a
 * caller that passed a yield hook, which the overloads below make a type error
 * to ignore for one that did not.
 */
export type EnsureFreshPdfOutcome = string | null | typeof RENDER_YIELDED;

/**
 * Is any report currently being rendered, or waiting for a slot?
 *
 * Exists for one purpose: keeping the Dropbox sweeper, which renders on a timer
 * no human is waiting on, out of the way of a render somebody is waiting for.
 * Everything above this line assumes a render was asked for by a person staring
 * at a spinner, and the two caps are sized for that. The sweeper breaks the
 * assumption, so it has to stand aside.
 *
 * It is bound as that sweeper's yield hook in `dropbox-sync-boot.ts` rather than
 * called by the sweeper itself, and `ensureFreshPdf` asks it synchronously at
 * the moment it would take a slot. The sweeper used to ask it directly and give up its whole
 * pass, which stood aside for a render the sweeper was usually not going to
 * perform: the report it delivers normally has a fresh file already, and that
 * answer comes off the cheap path with no slot taken. Nobody reached the
 * question who was going to draw anything, which is why the question moved.
 *
 * The cap is global and it is 2, and pdfkit is synchronous CPU work on the event
 * loop that also serves health checks. A sweep that renders while a PM is
 * downloading takes a slot that PM's next request would have used, and on a
 * jobsite cellular connection that is latency a person feels, for a push nobody
 * is waiting on. Standing aside costs that one report a minute.
 *
 * Deliberately `> 0` rather than `>= MAX_CONCURRENT_RENDERS`. Waiting until the
 * pool is saturated would still put the sweeper's render alongside a person's,
 * and the point is to stay out of the way entirely, not to avoid queueing.
 * `renderQueue.length` is in here too: a queued waiter means the pool was
 * saturated a moment ago and the next free slot is already owed to someone.
 *
 * The cost, stated because it is real: a process rendering continuously starves
 * a delivery that NEEDS a redraw. It no longer starves the others, which is the
 * whole change; and the sweeper's own ceiling bounds the rest, since a report
 * reaching it is delivered on the first quiet tick and at a 30 second tick
 * against a 10 minute ceiling there are twenty chances to find one. A deployment
 * where this genuinely starves is one where PDF rendering is the bottleneck, and
 * that is a different problem with a different fix.
 */
export function isRenderInFlight(): boolean {
  return activeRenders > 0 || renderQueue.length > 0;
}

interface ReportPdfState {
  pdfPath: string | null;
  pdfRevision: number | null;
  pdfLayoutVersion: string | null;
  pdfProjectName: string | null;
  revision: number;
  projectName: string;
}

async function readPdfState(reportId: number): Promise<ReportPdfState | null> {
  const [row] = await db
    .select({
      pdfPath: reportsTable.pdfPath,
      pdfRevision: reportsTable.pdfRevision,
      pdfLayoutVersion: reportsTable.pdfLayoutVersion,
      pdfProjectName: reportsTable.pdfProjectName,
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
 * All five conditions matter and none implies another. pdfPath being set says a
 * render has happened at all; pdfRevision matching revision says the content
 * has not changed since; pdfLayoutVersion matching says the renderer has not
 * changed since; pdfProjectName matching says the JOBSITE NAME has not changed
 * since; and the servability check says the file survived AND is a plain file
 * inside the PDF directory, which it has not when a report was created before
 * the mounted disk existed or someone cleaned up by hand.
 *
 * The name is a fourth axis because it is the one value on the deliverable that
 * this row does not own. It lives on `projects`, is joined in above, is drawn
 * on the cover, and goes into the filename the browser saves. Nothing else here
 * moves when a PM corrects a jobsite name, so without this condition a rename
 * changes the app and leaves every stored document contradicting it. Card
 * 86bb4p7af.
 *
 * Compared RAW on both sides, and that is not a detail. pdf-generator draws
 * `document.projectName.trim() || "Unnamed Project"`, so stamping that display
 * value while comparing against the column would make any jobsite whose name
 * has a leading or trailing space fail this check for ever: every download
 * would run a full render, silently, with nothing logged. Both sides are the
 * stored value. `ensure-fresh-pdf.test.ts` mutates one side to `.trim()` and
 * expects red.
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
 *
 * THE FIFTH CONDITION LEFT THIS PREDICATE and is now asked separately, at the
 * two call sites, as `await servableStoredFile(...)`. The four above are pure
 * comparisons between columns this function was handed; the fifth is a question
 * for the filesystem, and it stopped being answerable synchronously when it
 * grew from one `existsSync` into real containment. Both call sites were
 * already async, so the split costs two lines each and buys the whole check off
 * the event loop.
 *
 * It stays a TYPE GUARD rather than a boolean, and the honest reason is
 * narrower than the one written here first. Nothing consumes the narrowing:
 * both call sites hand `state.pdfPath` straight to a function that accepts
 * null. It is a guard so that a future caller which does something else with
 * the path gets `string` rather than `string | null`, and it costs nothing.
 */
function isFreshRow(state: ReportPdfState): state is ReportPdfState & {
  pdfPath: string;
} {
  return (
    state.pdfPath !== null &&
    state.pdfRevision === state.revision &&
    state.pdfLayoutVersion === PDF_LAYOUT_VERSION &&
    state.pdfProjectName === state.projectName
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
 *
 * IT ASKS THE FILESYSTEM NOW, and the version that compared strings was not
 * enough. `path.resolve` normalises `..` and never leaves the process, so a
 * link at an intermediate component passed it while `rename` followed that link
 * and landed the render outside the tree. Measured, both directions: `rename`
 * through a symlinked PARENT writes outside; `rename` onto a symlinked TARGET
 * replaces the link rather than following it, which is why the final component
 * needs no equivalent guard here and why a linked stored path repairs itself on
 * the next render.
 *
 * `absent` throws like the rest. On this side the parent is the directory the
 * rename is about to land in, so a parent that cannot be resolved is a write
 * that was going to fail anyway, and failing here names the reason.
 */
async function assertInsidePdfsDir(candidate: string): Promise<void> {
  const contained = await containedIn(PDFS_DIR, candidate);
  if (contained.kind !== "inside") {
    throw new Error(
      `refusing to write a report PDF outside ${path.resolve(PDFS_DIR)}`,
    );
  }
}

/** Why a stored path was refused. For the log; every caller gets null. */
type StoredFileRefusal =
  | "outside-pdfs-dir"
  | "resolves-elsewhere"
  | "symbolic-link"
  | "not-a-regular-file"
  | "unreadable"
  | "pdfs-dir-unresolvable";

function refuseStoredFile(
  pdfPath: string,
  reason: StoredFileRefusal,
  err?: unknown,
): null {
  logger.error(
    { storedPath: pdfPath, pdfsDir: path.resolve(PDFS_DIR), reason, err },
    "refusing to serve a stored report PDF that is not a plain file inside the PDF directory",
  );
  return null;
}

/**
 * The stored file, if it is one this server is willing to hand out.
 *
 * Containment is checked on the way OUT as well as on the way in, and the red
 * team is why. Refusing only the write turns the same bad column value from an
 * arbitrary file write into an arbitrary file READ streamed to any signed-in
 * user: the write throws, the catch below falls back to the stored path, and
 * the download route streams whatever is there. One guard on a value used in
 * both directions is not a guard.
 *
 * Nothing can produce such a row today. This is for the next writer of the
 * column, which is the same audience assertInsidePdfsDir was added for.
 *
 * TWO QUESTIONS, AND NEITHER ANSWERS THE OTHER. `containedIn` asks whether the
 * path really sits in the tree, walking the parent chain; it deliberately never
 * inspects the final component, because its first caller is about to unlink
 * something that may already be gone. The `lstat` here asks what the final
 * component IS. Reusing the shipped helper rather than writing a second one is
 * not tidiness: its position comparison is what refuses a link that stays
 * INSIDE the tree, and a hand-rolled parent check misses that shape completely.
 * Measured, with `<pdfs>/alias` pointing at `<pdfs>`: the parent resolves into
 * the root and `lstat` reports an ordinary regular file, so report 5's row
 * hands out report 9's bytes and every check but that one passes it.
 *
 * IT NEVER THROWS, and that is load-bearing rather than defensive. `existsSync`
 * swallowed every errno; `realpath` and `lstat` do not. Four of the six call
 * sites sit outside any try, and one of them is the LAST EXPRESSION of the
 * catch block whose whole stated purpose is that a download never fails for
 * content reasons. A propagated EACCES there would turn that guarantee into a
 * 500 on a client deliverable. So every errno is mapped, and the log carries
 * the reason and the error so an EIO is never read as an attack.
 *
 * ENOTDIR IS MISSING, NOT A REFUSAL, matching `openRegularFile` next door and
 * matching what this function did before: `existsSync` on
 * `<pdfs>/report-5.pdf/child.pdf` quietly answered false.
 *
 * The one case that is louder than before is a PDF directory that cannot be
 * resolved at all. `containedIn` answers `absent` for ENOENT on EITHER side, so
 * a lost mount would 404 every download and every delivery while saying
 * nothing, which is the failure report-artifacts.ts records as silent in the
 * worst way. It was equally silent through `existsSync`; it costs one syscall
 * on the missing path to stop being.
 *
 * WHICH SHAPES HEAL AND WHICH WEDGE, because they are indistinguishable from
 * the row and behave oppositely, and an operator reading the refusal line needs
 * to know whether to go and touch the disk:
 *
 *  - A link at the FINAL component heals. The refusal makes the row unfresh,
 *    the render targets that same path, and `rename` replaces a symlinked
 *    target rather than following it, so the next download is a real file and
 *    nothing outside was read or written.
 *  - A link at an INTERMEDIATE directory wedges. The read refuses, the write
 *    guard throws, the fallback refuses again, and the orphan sweep will not
 *    reclaim a non-file either, so nothing but this log line will ever mention
 *    it.
 *  - A DIRECTORY at the stored path wedges too, for a different reason:
 *    `rename` onto one fails, so the repair that saves the first case cannot
 *    run.
 *
 * WHAT IT DOES NOT SEE, stated rather than implied. A HARD link inside the
 * directory is a second name for an inode, indistinguishable from an ordinary
 * file to `lstat` and to `fstat` alike, so no path check can refuse one. It is
 * bounded rather than open: hard links cannot cross a filesystem, so the
 * reachable set is whatever else lives on the mounted disk, and creating one
 * needs the same write access to this directory that planting a symlink does.
 * That is the same residual `open-regular-file.ts` accepts for an intermediate
 * component swapped between the check and the open.
 */
async function servableStoredFile(
  pdfPath: string | null,
): Promise<string | null> {
  if (pdfPath === null) return null;

  const contained = await containedIn(PDFS_DIR, pdfPath);
  if (contained.kind === "outside") {
    // TWO POPULATIONS WEAR THIS ONE ANSWER, and only the log can tell them
    // apart. `containedIn` returns `outside` for a genuinely foreign path AND
    // for any non-ENOENT realpath failure on a path that really is inside, so
    // an EACCES or an EIO under the PDF directory arrives here looking exactly
    // like `/etc/passwd`. Both are refused, which is right, but calling a disk
    // fault "outside the PDF directory" sends an operator looking for an
    // attacker. The lexical test is what separates them, and it needs no
    // syscall: a path that is not even spelled inside the root was never a
    // resolution failure.
    const root = path.resolve(PDFS_DIR);
    const lexicallyInside = path.resolve(pdfPath).startsWith(root + path.sep);
    return refuseStoredFile(
      pdfPath,
      lexicallyInside ? "unreadable" : "outside-pdfs-dir",
    );
  }
  if (contained.kind === "relocated") {
    return refuseStoredFile(pdfPath, "resolves-elsewhere");
  }
  if (contained.kind === "absent") {
    // The candidate's parent is gone. Ordinarily that is the report's own
    // directory being cleaned up by hand, which is a missing file and not an
    // incident. A root that cannot be resolved is infrastructure.
    try {
      await fs.promises.realpath(PDFS_DIR);
    } catch (err) {
      return refuseStoredFile(pdfPath, "pdfs-dir-unresolvable", err);
    }
    return null;
  }

  let entry: fs.Stats;
  try {
    entry = await fs.promises.lstat(contained.path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return refuseStoredFile(pdfPath, "unreadable", err);
  }
  if (entry.isSymbolicLink()) {
    return refuseStoredFile(pdfPath, "symbolic-link");
  }
  if (!entry.isFile()) {
    return refuseStoredFile(pdfPath, "not-a-regular-file");
  }

  // The LEXICAL path `containedIn` handed back, never the realpathed one. That
  // module's own docblock is thirty lines on why: the realpathed spelling
  // matches nothing in the database, and wherever DATA_DIR is a mounted disk
  // it is a different string from what every row holds.
  return contained.path;
}

/**
 * Reports THIS PROCESS has already rendered and then declined to store.
 *
 * WITHOUT THIS, A DECLINE IS UNBOUNDED. The decline deliberately stamps nothing,
 * so `isFreshRow` and the servability check keep answering false, so the next download renders again and
 * discards that too. Under the old design that repetition cost one `existsSync`
 * per finding; now it is a whole pdfkit render, measured in this file at 88ms
 * for ten findings and 184ms for twenty-five with photographs, synchronous, on
 * the loop that also answers the health check. On every download. For ever.
 *
 * It is worse than "per download". The single-flight map above hands waiters
 * back to the top of the loop rather than to a settled answer, and a declining
 * report never becomes fresh, so each waiter starts its OWN render. N people
 * downloading one wedged report cost N renders, not one.
 *
 * The deploy that ships a renderer change moves `PDF_LAYOUT_VERSION`, which
 * makes every stored PDF stale at once, so the whole declining population
 * enters that state on the same afternoon rather than one report at a time.
 *
 * THIS IS NOT THE PREDICTION THE DESIGN REMOVED, and the difference is the
 * whole point. That prediction guessed what pdfkit would do with a file it had
 * never opened, and could be wrong. This remembers what a real render actually
 * DID, keyed on the only things that can change the answer.
 *
 * The layout version is deliberately NOT in the key. This map lives in the
 * process, and a process cannot outlive its own build, so a stale layout
 * version is unreachable here by construction.
 *
 * WHAT IT COSTS, said plainly rather than discovered later: a screenshot
 * repaired on disk no longer takes effect on the next download. It takes effect
 * on the next edit, the next rename, or the next deploy. That is a real
 * regression against "it rebuilds the moment the frames come back", accepted
 * because the alternative is a permanent render loop on the request path, and
 * because a file returning to that directory by hand is rare while downloads
 * are not.
 */
const declinedRenders = new Map<number, string>();

/**
 * Empty the decline memo. FOR TESTS, and it has no caller in the product.
 *
 * It exists because the memo is module state that outlives a single test, and
 * every fixture in this module's suites is the same report id at the same
 * revision under the same jobsite name. Without a reset, one test's decline
 * answers the next test's first call and that test silently measures the memo
 * instead of the thing it names. That already happened once while this was
 * being written.
 *
 * The alternative, giving each test a different revision, would make the two
 * tests that must call twice with the SAME key unwritable.
 */
export function clearDeclinedRenderMemo(): void {
  declinedRenders.clear();
}

function declineKey(state: ReportPdfState): string {
  // NUL as the separator, because a jobsite name is free text and every
  // PRINTABLE separator can appear inside one. The revision is a number and
  // cannot contribute one; the name can, and a collision here would hand back a
  // document stored under a different jobsite's name.
  return `${state.revision}\u0000${state.projectName}`;
}

async function regenerate(
  reportId: number,
  state: ReportPdfState,
  yieldIfRendering?: () => boolean,
): Promise<EnsureFreshPdfOutcome> {
  // Keep writing to the path already recorded. Recomputing it would move the
  // file every time someone renames a jobsite, leaving the old one orphaned on
  // a 10GB disk with nothing referencing it. The pretty name a browser saves
  // the download as is computed per request from the CURRENT project name, so
  // renaming still shows up where a person sees it.
  const targetPath =
    state.pdfPath ??
    path.join(PDFS_DIR, pdfStorageFilename(reportId, state.projectName));
  await assertInsidePdfsDir(targetPath);

  // Answered before the document is even loaded, because the answer cannot have
  // changed. See `declinedRenders`: this build already rendered this exact
  // revision of this jobsite and found the result worse than what is stored.
  //
  // The stored file is re-checked rather than assumed. If it has gone since the
  // decline was recorded, the memo is describing a comparison that no longer has
  // a second side, so it is dropped and the render happens for real.
  if (declinedRenders.get(reportId) === declineKey(state)) {
    const stored = await servableStoredFile(state.pdfPath);
    if (stored !== null) return stored;
    declinedRenders.delete(reportId);
  }

  const document = await loadReportDocument(reportId);
  if (!document) return null;

  // Refused outright when nothing about the report has changed and a good file
  // already exists. Logged and carried on with when the CONTENT moved.
  //
  // The distinction is the whole point, and it is 0007's reason 1 arriving at a
  // new door. That migration killed an earlier mass invalidation because "a
  // re-render can be WORSE than the file it replaces... the rename destroys the
  // copy that still had them", and this card performs the same population-wide
  // invalidation by a different mechanism: after a renderer change, EVERY report
  // takes this path, not just the edited ones. The red team caught that the
  // 63-line rationale on 0012 never revisited the reason 0007 gave.
  //
  // When the content moved, the new document is needed regardless: it says
  // something the old one does not, and a missing photograph is a smaller loss
  // than a report that contradicts the app. When only the RENDERER moved, the
  // stored file is the better deliverable, full stop. Nothing is lost by
  // declining, because the row stays stale and the report rebuilds the moment
  // the frames come back or a PM edits it.
  //
  // The name counts as content, and the paragraph above is why. A rename makes
  // the stored file "say something the app does not": it puts the wrong jobsite
  // on the cover of a document going to a general contractor. So a rename must
  // re-render even at the cost of the missing images, exactly as a content edit
  // does, and only a renderer change on its own still declines. Getting this
  // wrong is not a near miss: the freshness check would refuse this file for ever while
  // this branch refused to replace it, so every download would re-read the
  // document, stat every screenshot and log a warning, permanently, and the
  // report would keep the old name anyway. Card 86bb4p7af.
  //
  // NULL IS "CANNOT TELL", NOT "CHANGED", and only here. the freshness check above reads
  // null strictly, as "built by a renderer this process cannot vouch for", and
  // rebuilds. This branch must not, because null is what EVERY report in
  // production holds the moment this ships: reading it as a rename would make
  // the first download of any report with missing frames re-render without
  // them, destroying a good deliverable to fix a name that may not even have
  // changed. That is exactly the loss migration 0007 refused to take and this
  // branch exists to prevent, arriving through a new door. The stored file is
  // kept, the row stays stale, and it rebuilds the moment the frames come back
  // or a PM edits it.
  const nameDefinitelyChanged =
    state.pdfProjectName !== null && state.pdfProjectName !== state.projectName;
  const contentUnchanged =
    state.pdfRevision === state.revision && !nameDefinitelyChanged;
  // Render beside the target, never onto it. pdfkit streams over seconds, so
  // writing in place means every download during that window gets whatever
  // bytes have landed so far. The UUID keeps two renders of the same report
  // from sharing a temp file; rename is atomic within a filesystem, and staying
  // in the same directory is what guarantees they are one.
  const tempPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${randomUUID()}.tmp`,
  );

  const discardTemp = async () => {
    try {
      await fs.promises.unlink(tempPath);
    } catch {
      // Nothing to clean up, or we cannot. Either way the failure that matters
      // is the one being rethrown, or the decision already taken above it.
    }
  };

  // THE YIELD, and this is the only place it can be correct.
  //
  // A caller that renders on a timer has to stand aside for one that a person
  // is waiting on, because pdfkit is an uninterrupted synchronous block on the
  // loop that also answers the health check. What it must NOT do is stand aside
  // for a render that was never going to happen: every exit above this line
  // returns without drawing anything, and the one that matters most is the
  // cheap freshness path at the top of `ensureFreshPdf`, which is the state the
  // Dropbox sweeper finds a report in almost every time it delivers one.
  //
  // ASKED HERE RATHER THAN BY THE CALLER, and that is the whole design. A
  // caller-side predicate can only be "not fresh", which is an upper bound: it
  // is also true for a memoized decline, for a waiter on somebody else's
  // render, and for a report whose document will not load, none of which draws
  // anything. It is also read at a different moment from the render it
  // predicts, so an edit landing in between puts the timer's render into the
  // slot queue it was trying to keep clear. Two independent reviews rejected
  // that shape. Here the question is synchronous and adjacent to the
  // acquisition, so there is no window and no prediction.
  //
  // Nothing has been written at this point: `tempPath` is only a name until
  // `generatePdf` opens it, so a yield leaves the directory exactly as it was.
  if (yieldIfRendering?.()) return RENDER_YIELDED;

  let outcome: RenderOutcome;
  try {
    outcome = await withRenderSlot(() => generatePdf(document, tempPath));
  } catch (err) {
    await discardTemp();
    throw err;
  }

  // Counted apart, never summed. "The frame is missing" is the line an operator
  // acts on, so saying it about a file sitting on disk sends them looking for
  // an extraction failure that did not happen. The renderer keeps the two
  // reasons apart all the way here precisely so this log does not have to
  // guess, and folding them back into one number would put that lie into the
  // one message a person actually reads.
  const missing = outcome.omittedPhotos.filter((p) => p.reason === "missing");
  const unreadable = outcome.omittedPhotos.filter(
    (p) => p.reason === "unreadable",
  );

  // Through the containment guard, not the raw column, so this exit matches
  // every other exit from this module. EQUIVALENT MUTANT, measured: no input
  // can tell this from the raw column today, because `assertInsidePdfsDir` at
  // the top of this function already threw for anything outside. It stays as
  // defence in depth, which is the guard's own stated reason for existing. The guard's own docblock makes the
  // argument: one check on a value used in both directions is not a check, and
  // this branch RETURNS the path to a route that will stream it.
  const storedFile =
    outcome.omittedPhotos.length > 0 && contentUnchanged
      ? await servableStoredFile(state.pdfPath)
      : null;

  if (storedFile !== null) {
    // The document just rendered came out with fewer pictures than the one
    // already on disk, and nothing about the report has changed to justify
    // replacing it. Throw away what was rendered rather than the deliverable.
    await discardTemp();

    // Recorded so the next download does not repeat this render to reach the
    // same conclusion. Nothing that could change the answer is missing from the
    // key, and the entry dies with the process.
    declinedRenders.set(reportId, declineKey(state));

    logger.warn(
      {
        reportId,
        missingScreenshots: missing.length,
        unreadableScreenshots: unreadable.length,
        totalFindings: document.findings.length,
        storedPath: storedFile,
      },
      // States what was CHECKED, not what is hoped. Whether the stored file
      // actually has more pictures is not knowable here: nothing records what
      // it was rendered with, so a report whose stored copy was itself built
      // without a picture reaches this branch too.
      "declined to replace a stored report PDF for a renderer change alone; this render came out without some pictures",
    );
    return storedFile;
  }

  if (outcome.omittedPhotos.length > 0) {
    logger.error(
      {
        reportId,
        missingScreenshots: missing.length,
        unreadableScreenshots: unreadable.length,
        totalFindings: document.findings.length,
      },
      "rendering a report PDF without some screenshots; the new file will have fewer images than the one it replaces",
    );
  }

  try {
    await fs.promises.rename(tempPath, targetPath);
  } catch (err) {
    await discardTemp();
    throw err;
  }

  // A render that was STORED settles anything an earlier decline recorded, even
  // when this one also lost pictures: whatever is on disk now came from this
  // build, so there is no older comparison left to skip a render for.
  //
  // EQUIVALENT MUTANT, measured: deleting this line changes nothing today,
  // because reaching here at all means the memo did not match, `revision` only
  // ever increases, and the map holds one entry per report so a stale one
  // cannot accumulate. It stays because "the memo describes the file on disk"
  // is the invariant, and leaving an entry that describes a replaced file is
  // the kind of thing that becomes true later.
  declinedRenders.delete(reportId);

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
  //
  // pdfProjectName takes `document.projectName`, for the same reason
  // `document.revision` is used above and NOT the current row: the document is
  // what was drawn. A rename landing while pdfkit was streaming would otherwise
  // be recorded as though this file carried it. Writing what actually went into
  // the file leaves the column below the current name, which correctly marks it
  // stale and rebuilds on the next request.
  //
  // The RAW value, never `.trim()`. pdf-generator draws the trimmed form, but
  // the freshness check compares this against the stored jobsite name, so trimming here
  // would make any name with surrounding whitespace permanently unfresh and put
  // a full render on every single download.
  //
  // ACCEPTED RACE, stated rather than closed. A rename landing while pdfkit is
  // streaming means this request serves bytes carrying the OLD jobsite name,
  // and the download route's filename came from a read taken earlier still, so
  // the two can disagree for that one response. The row is left correctly
  // stale, so the very next download is right. Closing it would mean re-reading
  // freshness after every render and re-rendering on a mismatch, which is a
  // second database round trip on every download plus a loop that a jobsite
  // being renamed twice could keep alive. Raised by cross-model review; the
  // trade is one wrong filename against a render loop. If it ever matters, the
  // fix is to compare once and answer 409, not to re-render.
  //
  // This is the ONLY statement in the codebase that writes any of these four
  // columns. report-pipeline.ts writes `pdfPath: null` on insert and then calls
  // this function; leaving exactly one renderer was the point of that change,
  // and a defensive stamp added there would be the second writer this column's
  // migration comment warns about.
  await db
    .update(reportsTable)
    .set({
      pdfPath: targetPath,
      pdfRevision: document.revision,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
      pdfProjectName: document.projectName,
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
async function renderOnce(
  reportId: number,
  yieldIfRendering?: () => boolean,
): Promise<EnsureFreshPdfOutcome> {
  // Re-read before rendering. Between the caller's check and getting here,
  // another request may have finished the very render this one was about to
  // start, and rendering again would be pure waste on a request a PM is
  // waiting on.
  const current = await readPdfState(reportId);
  if (!current) return null;
  if (isFreshRow(current)) {
    const servable = await servableStoredFile(current.pdfPath);
    if (servable !== null) return servable;
  }

  try {
    return await regenerate(reportId, current, yieldIfRendering);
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
        // The third axis, and it needs naming here for the same reason the
        // other two do: a name-stale fallback is INVISIBLE on the page it
        // serves. The revision line matches perfectly and only the jobsite on
        // the cover is wrong, so this field is the only place an operator can
        // learn which axis failed to rebuild.
        nameStale: current.pdfProjectName !== current.projectName,
      },
      "could not regenerate report PDF; serving the stale file if one exists",
    );
    return await servableStoredFile(current.pdfPath);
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
export async function ensureFreshPdf(reportId: number): Promise<string | null>;
/**
 * The same function, for a caller that renders on a timer nobody is waiting on.
 *
 * `yieldIfRendering` is asked at the render boundary and nowhere else, so the
 * answer costs nothing on the path that serves a file already on disk. See the
 * call site in `regenerate` for why the question lives there rather than here.
 * A function rather than a boolean because the answer is taken at the boundary
 * rather than at the call, and the two are several awaits apart. Not because it
 * is asked repeatedly: an attempt either stands aside or renders, so the
 * boundary is reached at most once per call.
 */
export async function ensureFreshPdf(
  reportId: number,
  yieldIfRendering: () => boolean,
): Promise<EnsureFreshPdfOutcome>;
export async function ensureFreshPdf(
  reportId: number,
  yieldIfRendering?: () => boolean,
): Promise<EnsureFreshPdfOutcome> {
  for (let attempt = 0; attempt < MAX_RENDER_ATTEMPTS; attempt++) {
    const state = await readPdfState(reportId);
    if (!state) return null;

    // Cheap path first, outside the lock: one query, four column comparisons
    // and the containment check. Without this, every download of every report
    // would queue behind any regeneration of the same report, including the
    // overwhelmingly common case where there is nothing to regenerate.
    //
    // It used to be "one query and one stat", and the check that replaced that
    // stat is why this whole call is off the loop rather than synchronous.
    if (isFreshRow(state)) {
      const servable = await servableStoredFile(state.pdfPath);
      if (servable !== null) return servable;
    }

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
    let tracked: Promise<EnsureFreshPdfOutcome>;
    tracked = renderOnce(reportId, yieldIfRendering).finally(() => {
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
  const servable = await servableStoredFile(settled?.pdfPath ?? null);
  if (servable) {
    logger.warn(
      { reportId, attempts: MAX_RENDER_ATTEMPTS },
      "gave up re-rendering a report that keeps being edited; serving the last rendered file",
    );
  }
  return servable;
}
