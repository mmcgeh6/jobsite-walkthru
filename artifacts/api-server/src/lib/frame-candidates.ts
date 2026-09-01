import fs from "fs/promises";
import path from "path";
import { openRegularFile } from "./open-regular-file";
import { STRIP_DIR_NAME } from "./frame-strip";
import {
  isRotation,
  rotateJpeg,
  rotatedScreenshotName,
} from "./screenshot-rotation";
import { and, eq, asc, isNull, sql } from "drizzle-orm";
import {
  findingFrameCandidatesTable,
  findingsTable,
  reportsTable,
} from "@workspace/db";
import { DB_NOW_NAIVE } from "@workspace/db/schema";

/**
 * The database half of the frame picker: listing a finding's candidates, and
 * adopting one of them.
 *
 * EVERY FUNCTION HERE TAKES ITS DATABASE HANDLE AS AN ARGUMENT and this module
 * imports no pool. That is what makes the transaction below reachable by the
 * suite: `@workspace/db` opens a Postgres pool at module load, so a module that
 * imports `db` directly is unreachable by `pnpm run test` and every guarantee in
 * it rests on a manual gate nobody runs. Part A learned this the expensive way,
 * and `dropbox-sync-sql.ts` exists for the same reason.
 *
 * The handle is typed structurally rather than as drizzle's `NodePgDatabase`, so
 * a test can pass a recording fake without reproducing the whole generic. The
 * cost is that a wrong column name is a runtime error here rather than a compile
 * error, which is what the rendered-SQL assertions in the test file are for.
 */

/** The transaction-shaped subset of drizzle this module actually uses. */
export interface CandidateDb {
  select: (shape?: unknown) => any;
  update: (table: unknown) => any;
}

/**
 * Where a chosen frame is written, given the candidate row's own id.
 *
 * `frame_<n>.jpg` ALREADY, deliberately, so that `SERVABLE_SCREENSHOT_FILENAME`
 * needs no third alternation and `resolveOwnedScreenshotPath` keeps working
 * untouched. Part A's premise that the served-filename alternation must not be
 * widened survives this card intact, which it would not have under a name like
 * `alt_3_7.jpg`.
 *
 * The offset is what keeps it from colliding with a positional
 * `frame_<display_order>.jpg` in the same directory. Candidate ids are a global
 * serial, so the smallest name this can produce is `frame_1001.jpg`, and a
 * collision would need a report carrying more than a thousand findings. The
 * write itself still uses an exclusive create, so if that ever stopped being
 * true it would be a loud failure rather than one report quietly overwriting
 * another finding's screenshot.
 */
export const CHOSEN_NAME_OFFSET = 1000;

export function chosenScreenshotName(candidateId: number): string {
  return `frame_${CHOSEN_NAME_OFFSET + candidateId}.jpg`;
}

export interface CandidateRow {
  id: number;
  frameIndex: number;
  path: string;
  thumbPath: string;
  offsetMs: number;
  expiresAt: Date;
  reclaimedAt: Date | null;
  chosenAt: Date | null;
  screenshotPath: string | null;
  originalScreenshotPath: string | null;
  /** Null unless the PM has turned this finding's picture; then it is the source. */
  unrotatedScreenshotPath: string | null;
  /**
   * The angle the PM has already put this finding at, which adopting carries
   * into the frame it adopts. Read from the row and never from the request: a
   * client-supplied angle would let a stale tab decide what bytes get written.
   */
  screenshotRotation: number;
  findingTimestamp: string | null;
}

/**
 * Every candidate row for one finding, scoped by its report.
 *
 * THE JOIN IS THE AUTHORIZATION, and this is the sentence to read before
 * touching this function. Not the containment check the caller runs afterwards,
 * which only answers "is this path inside the screenshots tree" and says yes to
 * every report's directory. The only thing standing between report 5's URL and
 * report 3's frame is `f.report_id = $reportId` below, in the same statement as
 * the finding id.
 *
 * ONE STATEMENT, never "fetch the candidate, then check its finding belongs to
 * the report". Two statements are a refactor away from being separated, and this
 * repository has already shipped the defect where a helper did containment while
 * its caller assumed it did ownership.
 */
export function candidateRowsQuery(
  db: CandidateDb,
  reportId: number,
  findingId: number,
) {
  return db
    .select({
      id: findingFrameCandidatesTable.id,
      frameIndex: findingFrameCandidatesTable.frameIndex,
      path: findingFrameCandidatesTable.path,
      thumbPath: findingFrameCandidatesTable.thumbPath,
      offsetMs: findingFrameCandidatesTable.offsetMs,
      expiresAt: findingFrameCandidatesTable.expiresAt,
      reclaimedAt: findingFrameCandidatesTable.reclaimedAt,
      chosenAt: findingFrameCandidatesTable.chosenAt,
      screenshotPath: findingsTable.screenshotPath,
      originalScreenshotPath: findingsTable.originalScreenshotPath,
      // Read so that adopting a frame records the UNTURNED picture as the
      // original rather than a derived one. See the pointer write below.
      unrotatedScreenshotPath: findingsTable.unrotatedScreenshotPath,
      // Read so that adopting CARRIES the turn instead of clearing it.
      //
      // ITS ABSENCE WOULD BE SILENT, which is why it is called out here rather
      // than left to read as one more column. Dropping this line makes
      // `target.screenshotRotation` undefined, undefined is falsy, the carry
      // branch is never taken, and adopting quietly goes back to discarding the
      // PM's turn with no error and no failing assertion anywhere that does not
      // check the stored VALUE.
      screenshotRotation: findingsTable.screenshotRotation,
      // The moment the finding describes, which is what the strip was captured
      // around and what every offset is rendered relative to.
      findingTimestamp: findingsTable.timestamp,
    })
    .from(findingFrameCandidatesTable)
    .innerJoin(
      findingsTable,
      eq(findingFrameCandidatesTable.findingId, findingsTable.id),
    )
    .where(
      and(
        eq(findingFrameCandidatesTable.findingId, findingId),
        eq(findingsTable.reportId, reportId),
      ),
    )
    .orderBy(asc(findingFrameCandidatesTable.frameIndex));
}

/**
 * Is this row one a caller may still be served or may still adopt?
 *
 * Kept as one predicate applied in one place, rather than as a filter written
 * into each query, because the list route and the image route MUST agree. If the
 * image route's filter is even slightly looser, a frame withdrawn by a choice
 * stays fetchable at a deterministic URL for as long as its unlink is pending,
 * which is precisely the state the withdrawal exists to end.
 */
export function isLive(row: CandidateRow, now: Date): boolean {
  // Truthiness on the two tombstones rather than `=== null`, because a row that
  // arrives without the column at all must read as NOT set. Under `=== null` an
  // absent column makes every row look reclaimed and the strip silently empties;
  // under this, an absent column reads as live, which is the direction that
  // fails loudly.
  return (
    !row.reclaimedAt && !row.chosenAt && row.expiresAt.getTime() > now.getTime()
  );
}

export async function listCandidates(
  db: CandidateDb,
  reportId: number,
  findingId: number,
  now: Date,
): Promise<CandidateRow[]> {
  const rows: CandidateRow[] = await candidateRowsQuery(
    db,
    reportId,
    findingId,
  );
  return rows.filter((r) => isLive(r, now));
}

/**
 * Take the report's row before anything under it.
 *
 * ONE ORDER FOR THE WHOLE PRODUCT. `patchFinding`, `addFinding` and
 * `deleteFinding` all reach the report before the finding, so any transaction
 * here that took a finding or a candidate first would deadlock against an
 * ordinary edit arriving at the same instant. Which side Postgres aborts is not
 * ours to choose, and the side that loses may be the one that has already
 * written a file.
 */
async function lockReport(
  db: CandidateDb,
  reportId: number,
): Promise<Array<{ id: number }>> {
  return db
    .select({ id: reportsTable.id })
    .from(reportsTable)
    .where(eq(reportsTable.id, reportId))
    .for("update");
}

/**
 * A refusal raised AFTER the transaction has written something.
 *
 * `db.transaction(cb)` COMMITS when `cb` returns and rolls back only when it
 * THROWS. So a plain `return { ok: false }` past the first write is not a
 * refusal at all: it commits everything done so far and then reports failure.
 * Three independent reviewers found the same instance of that here, and it was
 * the worst defect in this feature. The revision bump, the `chosen_at` stamp
 * and the blanket reclaim would all commit, the finding would report `chosen`
 * for ever with its alternates purged, its screenshot unchanged and no original
 * recorded to restore, the contractor would receive a re-delivered PDF, and the
 * PM would be told "Frame not found".
 *
 * `routes/reports.ts` already carries `RollbackWith` for exactly this and uses
 * it four times. This is the same pattern, local to this module so it can be
 * thrown from inside the transaction callback and caught at its edge.
 */
export class RollbackWith extends Error {
  constructor(readonly kind: ChooseRefusalKind) {
    super(kind);
  }
}

/**
 * Turn an escaped sentinel back into an outcome.
 *
 * CALLED OUTSIDE `db.transaction`, never inside it, and that is the whole
 * point. An earlier version caught the sentinel in a wrapper around this
 * module's own transaction callback, so the throw never crossed the transaction
 * boundary and the writes it was raised to undo committed anyway: the rollback
 * mechanism was present, correct in shape, and completely inert. Four review
 * rounds landed on this one function and three of them left a version of this
 * defect behind.
 *
 * `routes/reports.ts` has the same helper inline on three transactions, always
 * in a `.catch` chained onto the transaction rather than inside the callback.
 * This is that, named.
 */
export function refusalFromRollback(err: unknown): ChooseOutcome {
  if (err instanceof RollbackWith) return { ok: false, kind: err.kind };
  throw err;
}

export type ChooseRefusalKind =
  | "not_found"
  | "gone"
  | "revision_conflict"
  | "already_chosen";

export type ChooseOutcome =
  | {
      ok: true;
      /** True when this exact index was already chosen: a retry, not a change. */
      repeat: boolean;
      newScreenshotPath: string;
      previousScreenshotPath: string | null;
      stripDir: string | null;
    }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "gone" }
  | { ok: false; kind: "revision_conflict" }
  | { ok: false; kind: "already_chosen" };

export interface ChooseArgs {
  reportId: number;
  findingId: number;
  frameIndex: number;
  expectedRevision: number;
  userId: number | null;
  now: Date;
  /**
   * Copies the chosen frame to its new name. Injected so the suite can drive
   * every branch below without a filesystem, and so a write failure is an
   * ordinary rejected promise rather than a partially applied transaction.
   */
  /** Resolves true when it CREATED the file, false when one was already there. */
  copyFrame: (from: string, to: string) => Promise<boolean>;
  /**
   * Answers whether a path this module is about to write is inside the
   * screenshots tree. Injected, like `copyFrame`, so this module keeps taking
   * no dependency on where that tree is.
   */
  withinRoot: (candidate: string) => Promise<boolean>;
  /**
   * Removes a frame this call wrote, when the write that follows it fails.
   * Optional so a test can leave it out and see the copy stand.
   */
  discardFrame?: (at: string) => Promise<void>;
  /** The bytes, or null when the file this path names is gone. */
  readSource: (filePath: string) => Promise<Buffer | null>;
  /**
   * Writes bytes under a name nothing else may already own, resolving true when
   * it CREATED the file.
   *
   * It MUST tolerate an existing name whose bytes match, and refuse one whose
   * bytes differ. A turned file's name is a pure function of its source and its
   * angle, so restoring at an angle the finding was directly turned to earlier
   * derives the name that first turn already wrote and left behind. Turn, adopt,
   * restore is an ordinary sequence rather than a corner, so a bare exclusive
   * create would fail on the common path. The encode is deterministic in source,
   * angle and quality, so the collision holds the same picture; bytes that
   * differ are somebody else's file and refusing is correct.
   */
  writeExclusive: (filePath: string, bytes: Buffer) => Promise<boolean>;
}

/** What a picker write stores, plus the files it is responsible for undoing. */
interface CarriedTurn {
  screenshotPath: string;
  screenshotRotation: number;
  unrotatedScreenshotPath: string | null;
  /** Every file THIS call created, in the order it created them. */
  created: string[];
}

/**
 * Put an unturned picture at the angle the finding is already at.
 *
 * THE ANGLE DESCRIBES THE CAMERA, NOT THE FRAME. Every frame in a strip comes
 * from the same few seconds of the same walkthrough, so if the finding's picture
 * is on its side then so is every alternate. A PM who has already said which way
 * is up should not have to say it again for each frame they audition.
 *
 * This REVERSES the pair of writes that used to clear `screenshot_rotation` and
 * `unrotated_screenshot_path` here. The reason recorded for clearing them was
 * that the adopted file carries no turn in its bytes, so the row would claim an
 * angle its picture did not have and the next turn would read
 * `unrotated_screenshot_path` and resurrect the frame the PM had just replaced.
 * That reason is answered rather than overruled: the bytes ARE turned now, and
 * the source recorded beside them is the file they were turned from.
 *
 * ZERO RETURNS BEFORE THE DESTINATION IS EVEN DERIVED, and that is not an
 * optimisation. `rotateJpeg` hands back the same buffer at 0, so continuing
 * would write it to a name ending `_r0.jpg`, which `SERVABLE_SCREENSHOT_FILENAME`
 * deliberately refuses: a finding nobody has turned would stop being able to
 * serve its own picture. At zero this must leave the disk and the row exactly as
 * the old code left them.
 *
 * `rotateJpeg` is called rather than injected, on purpose. A stubbed rotation
 * would let every test pass while the picture came out a quarter turn from where
 * it belongs, because the only thing that can tell 90 from 270 is real pixels.
 */
async function carryTurn(
  unturnedPath: string,
  rotation: number,
  createdUnturned: boolean,
  deps: Pick<ChooseArgs, "readSource" | "writeExclusive" | "withinRoot">,
): Promise<CarriedTurn> {
  const created = createdUnturned ? [unturnedPath] : [];
  if (rotation === 0) {
    return {
      screenshotPath: unturnedPath,
      screenshotRotation: 0,
      unrotatedScreenshotPath: null,
      created,
    };
  }

  // NARROWED FROM THE COLUMN, not asserted. `screenshot_rotation` is a
  // `smallint`, so it arrives as a plain number, and the CHECK constraint that
  // keeps it to a quarter turn lives in the schema rather than in the type. The
  // constraint's own comment says it exists because the column outlives the
  // route, so this is the same argument one layer up: a value that is not a
  // quarter turn must stop here rather than reach sharp, which would happily
  // turn a picture 45 degrees and store it as the finding's screenshot.
  if (!isRotation(rotation)) {
    throw new Error(`not a quarter turn: ${rotation}`);
  }

  // A BASENAME, so it has to be joined. `rotatedScreenshotName` returns
  // `frame_1042_r90.jpg` and nothing else; handing that straight to a write
  // would put it beside the process working directory instead of beside its
  // source, and the containment check below would be the only thing to notice.
  const turnedPath = path.join(
    path.dirname(unturnedPath),
    rotatedScreenshotName(unturnedPath, rotation),
  );
  if (!(await deps.withinRoot(turnedPath))) {
    throw new Error(
      `turned screenshot resolved outside the tree: ${turnedPath}`,
    );
  }

  // THROWN, not refused. Every routine refusal on both callers is decided before
  // anything is written; by the time this runs the revision has been bumped, so
  // an unreadable source is a genuine fault and has to roll the whole thing back
  // rather than commit a bump for a change that did not happen.
  const bytes = await deps.readSource(unturnedPath);
  if (!bytes) {
    throw new Error(`could not read the picture to turn: ${unturnedPath}`);
  }

  const turned = await rotateJpeg(bytes, rotation);
  if (await deps.writeExclusive(turnedPath, turned)) created.push(turnedPath);

  return {
    screenshotPath: turnedPath,
    screenshotRotation: rotation,
    unrotatedScreenshotPath: unturnedPath,
    created,
  };
}

/**
 * Undo every file a failed write created, and NOTHING else.
 *
 * A file this call did not create belongs to somebody else: an exclusive create
 * that tolerated an existing name did so because the bytes matched, which means
 * an earlier visit to the same angle wrote it and something may still point at
 * it. Deleting it here would be this feature reaching outside its own blast
 * radius, which is the exact rule `copyFrameExclusive` states about itself.
 *
 * Reverse order so a directory empties from the leaf. A discard that throws must
 * not stop the others and must not replace the error that brought us here: the
 * original failure is what the caller has to see.
 */
async function discardCreated(
  created: readonly string[],
  discardFrame?: (at: string) => Promise<void>,
): Promise<void> {
  if (!discardFrame) return;
  for (const at of [...created].reverse()) {
    await discardFrame(at).catch(() => {});
  }
}

/**
 * Adopt one candidate as the finding's screenshot.
 *
 * THE ORDER IS THE DESIGN, and every line of it was moved here from somewhere
 * worse. The rule it obeys: every refusal the database can issue must be issued
 * BEFORE the first irreversible act, and the irreversible act is the last thing
 * before the commit.
 *
 * The rejected order copied the chosen frame over the finding's existing
 * screenshot first and validated afterwards. Three reviewers found the same
 * consequence independently: two taps arrive, both copy, the filesystem decides
 * which bytes survive, and only then do they race on the database. `chosen_at`
 * then names one frame while the disk holds another, permanently, in a document
 * the general contractor has already been sent. Worse, every ordinary refusal on
 * that path returned its correct status code with the screenshot already
 * replaced, and a test asserting status codes passes all of them.
 *
 * TWO THINGS MAKE THAT UNREACHABLE HERE.
 *
 * The `FOR UPDATE` on the claim is the mutual exclusion. A `WHERE chosen_at IS
 * NULL` on a bare update serialises the STAMP but not the file write, and the
 * file write is the one that matters.
 *
 * And the write is ADDITIVE. The chosen frame goes to a new name and the
 * finding's pointer moves at it, so nothing is overwritten and the failure modes
 * collapse: a crash before the commit leaves an orphan JPEG that dies with its
 * report, and there is no state in which the database and the served bytes
 * disagree. It also means the incumbent frame survives, which is what makes
 * `restoreOriginal` possible at all.
 */
export async function chooseCandidate(
  db: CandidateDb,
  args: ChooseArgs,
): Promise<ChooseOutcome> {
  const { reportId, findingId, frameIndex, now } = args;

  // 0. THE REPORT FIRST. Not because anything is read from it here, but because
  //    of the ORDER: every other write in this product takes the report's row
  //    before it takes a finding's, and a transaction that reversed that would
  //    deadlock against an ordinary finding edit arriving at the same moment.
  //    Postgres resolves a deadlock by aborting one side, and the side it
  //    aborts might be this one, half way through, which is a far worse outcome
  //    here than a moment of waiting.
  //
  //    A bare lock rather than the bump, so a refusal below still writes
  //    nothing.
  const held = await lockReport(db, reportId);
  if (held.length === 0) return { ok: false, kind: "not_found" };

  // 1. CLAIM. Locked, scoped, and unfiltered by liveness on purpose: the branch
  //    below needs to tell "no such index" from "expired" from "already chosen",
  //    and a query that filtered them out would collapse all three into zero
  //    rows and answer 404 to a PM whose strip simply aged out.
  const rows: CandidateRow[] = await candidateRowsQuery(
    db,
    reportId,
    findingId,
  ).for("update", { of: findingFrameCandidatesTable });

  if (rows.length === 0) return { ok: false, kind: "not_found" };

  const target = rows.find((r) => r.frameIndex === frameIndex);
  if (!target) return { ok: false, kind: "not_found" };

  // A retry, not a change. On a jobsite the request usually arrives and the
  // RESPONSE is what gets lost, so answering 409 here would report a failure for
  // an operation that worked, on the one path where the PM cannot check by
  // trying again.
  if (target.chosenAt) {
    return {
      ok: true,
      repeat: true,
      newScreenshotPath: target.screenshotPath ?? "",
      previousScreenshotPath: target.originalScreenshotPath,
      stripDir: path.dirname(target.path),
    };
  }

  // A DIFFERENT frame was already adopted. Genuine conflict: the alternates are
  // gone and this caller is looking at a strip that no longer exists.
  if (rows.some((r) => r.chosenAt)) {
    return { ok: false, kind: "already_chosen" };
  }

  if (target.reclaimedAt) return { ok: false, kind: "gone" };
  if (target.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, kind: "gone" };
  }

  // THE DESTINATION IS RESOLVED AND CHECKED HERE, before the first write, and
  // its position in this function is the whole point.
  //
  // It sat below the revision bump and the two stamps in an earlier version, so
  // a report directory that had gone missing or been relocated produced a 404
  // that COMMITTED the bump, the claim and the blanket reclaim: the strip was
  // destroyed permanently, the screenshot never moved, no original was recorded,
  // and the contractor received a re-delivered document. Everything a refusal
  // can decide has to be decided before anything is written.
  const stripDir = path.dirname(target.path);

  // The purge's own name check, applied to the WRITE. Without it the two
  // disagree about how far to trust the same stored path: a row one level
  // shallower than `report_<id>/strip_<n>/strip_NNN.jpg` would have its purge
  // safely refused while its adopted screenshot was written a level up, into
  // the screenshots root or another report's directory.
  if (!STRIP_DIR_NAME.test(path.basename(stripDir))) {
    return { ok: false, kind: "not_found" };
  }
  const reportDir = path.dirname(stripDir);
  const newPath = path.join(reportDir, chosenScreenshotName(target.id));
  if (!(await args.withinRoot(newPath))) {
    return { ok: false, kind: "not_found" };
  }

  // 2. THE GUARDED BUMP, before anything is written. Same shape as the four
  //    other guarded bumps in `routes/reports.ts`: the concurrency check lives
  //    in the WHERE, never as a read-then-compare, and matching zero rows IS the
  //    conflict.
  //
  //    `updated_at` is set EXPLICITLY and that is not decoration. The column
  //    forbids `$onUpdate` (its own comment says so, because the Dropbox sweeper
  //    writing to this row would otherwise reset the quiet period it is waiting
  //    on), so it moves only where a route moves it. Delivery eligibility is
  //    anchored on `updated_at`, so a bump without it rebuilds the PDF on the
  //    next download and never re-delivers the corrected report to the client's
  //    Dropbox. Every test in this file would still be green.
  const bumped = await db
    .update(reportsTable)
    .set({
      revision: sql`${reportsTable.revision} + 1`,
      updatedAt: DB_NOW_NAIVE,
      updatedBy: args.userId,
    })
    .where(
      and(
        eq(reportsTable.id, reportId),
        eq(reportsTable.revision, args.expectedRevision),
      ),
    )
    .returning({ id: reportsTable.id });

  if (bumped.length === 0) return { ok: false, kind: "revision_conflict" };

  // 3. Both stamps, in the same commit as the pointer move.
  //
  //    `chosen_at` is what stops a second choice; `reclaimed_at` is what stops
  //    the strip being listed. They are stamped together because a commit that
  //    carried only one of them would leave a finding that is chosen and still
  //    offers a picker, or listed and no longer choosable.
  // CONDITIONAL, even though the row is already locked above.
  //
  // Under the lock this can only match, so the predicate looks like noise. It
  // is here because it is the difference between one mechanism and two: if the
  // lock is ever weakened, moved or lost to a refactor, an unconditional stamp
  // silently starts overwriting a live choice while this one starts refusing.
  // It also means the statement the SQL gate runs against the real schema is
  // the statement the product runs, rather than a stricter one written to make
  // a gate look thorough.
  const claimed = await db
    .update(findingFrameCandidatesTable)
    .set({ chosenAt: now })
    .where(
      and(
        eq(findingFrameCandidatesTable.id, target.id),
        isNull(findingFrameCandidatesTable.chosenAt),
        isNull(findingFrameCandidatesTable.reclaimedAt),
      ),
    )
    .returning({ id: findingFrameCandidatesTable.id });

  // THROWN, not returned. The bump above has already written, so returning here
  // would commit a revision increment for a choice that did not happen: the PDF
  // would rebuild and the report would re-deliver to the contractor with nothing
  // changed. Under the row lock this branch should be unreachable, which is
  // exactly why it must fail safely rather than plausibly.
  if (claimed.length === 0) throw new RollbackWith("already_chosen");

  await db
    .update(findingFrameCandidatesTable)
    .set({ reclaimedAt: now })
    .where(
      and(
        eq(findingFrameCandidatesTable.findingId, findingId),
        isNull(findingFrameCandidatesTable.reclaimedAt),
      ),
    );

  // 4. The only filesystem act, and it creates rather than replaces.
  //
  //    THE COPY IS UNDONE IF ANYTHING AFTER IT FAILS. The destination name is
  //    derived from the row id, so it is the same on every attempt: a rollback
  //    that left the file behind would make the exclusive create refuse for
  //    ever, and the database would say no choice happened while the filesystem
  //    made that choice impossible. Removing it here covers the rollback; the
  //    reader below covers a process that died before it could.
  //    The destination was resolved and checked above, before the first write.
  //    It is the REPORT directory, the strip's parent, never the finding's own
  //    screenshot directory: `screenshotPath` is null on a finding whose
  //    extraction failed, and falling back to the candidate's own directory put
  //    the adopted frame inside `strip_<n>/`, which the route removes seconds
  //    later.
  // Whether THIS call created the file, so the undo below removes only what it
  // is responsible for. A leftover from a crashed earlier attempt is tolerated
  // by the copy (identical bytes, same deterministic name) and must not then be
  // removed on a failure that has nothing to do with it.
  //    A FAILING COPY CLEANS UP AFTER ITSELF, and the caller deliberately does
  //    not. Discarding here on any throw would delete a destination this call
  //    did not create: an unreadable source and a pre-existing file with
  //    DIFFERENT bytes both throw, and the second one is somebody else's file,
  //    which is the exact case the exclusive create exists to protect.
  const created = await args.copyFrame(target.path, newPath);

  // EVERY FILE THIS CALL CREATED, not one flag for one file. The turn below adds
  // a second write, so a single boolean can no longer say what the undo owns:
  // it would either leave the turned file behind on a rollback, or delete a copy
  // that a previous attempt made and this one merely reused.
  let owned: string[] = created ? [newPath] : [];
  // What the finding ends up pointing at, which is the turned file whenever the
  // PM had turned this finding. Reported back so the route and its tests read
  // the picture that was actually stored rather than the copy it came from.
  let chosenPath = newPath;

  try {
    // 4b. The turn, carried into the frame being adopted.
    //
    //     INSIDE THIS TRY, and it is the reason the try now opens above the
    //     copy's own bookkeeping rather than only around the pointer write. A
    //     throw between the copy and the pointer used to escape the catch
    //     entirely and leak the copy for good.
    const turn = await carryTurn(
      newPath,
      target.screenshotRotation,
      created,
      args,
    );
    owned = turn.created;

    // 5. The pointer. `original_screenshot_path` is written only when it is
    //    still null, so a restore followed by anything else can never lose the
    //    frame the pipeline originally picked.
    await db
      .update(findingsTable)
      .set({
        screenshotPath: turn.screenshotPath,
        // THE UNROTATED PICTURE IS WHAT GETS REMEMBERED, not whatever the
        // pointer happened to name. A PM who turned this finding is pointing at
        // a derived file, and recording that as "the original" would make a
        // later restore hand back turned bytes labelled as untouched, so the
        // next turn would turn them a second time.
        originalScreenshotPath: sql`coalesce(${findingsTable.originalScreenshotPath}, ${target.unrotatedScreenshotPath ?? target.screenshotPath})`,
        // ADOPTING A FRAME CARRIES THE TURN. These two come from `carryTurn`
        // together with the path above, and the three cannot be set apart from
        // each other: `findings_rotation_source_agrees` requires an angle and a
        // source to be present or absent together, and the picture the path
        // names has to be the one the angle describes.
        //
        // This used to clear both, so an adopted frame arrived on its side for a
        // PM who had already turned the finding, and adopting silently undid
        // work they had done. The reason recorded for clearing was that the
        // adopted file carried no turn in its bytes; it does now.
        screenshotRotation: turn.screenshotRotation,
        unrotatedScreenshotPath: turn.unrotatedScreenshotPath,
      })
      .where(eq(findingsTable.id, findingId));

    chosenPath = turn.screenshotPath;
  } catch (err) {
    await discardCreated(owned, args.discardFrame);
    throw err;
  }

  return {
    ok: true,
    repeat: false,
    newScreenshotPath: chosenPath,
    previousScreenshotPath: target.screenshotPath,
    stripDir,
  };
}

/**
 * The finding row `restoreOriginal` locks, as a builder rather than inline.
 *
 * EXTRACTED SO ITS COLUMNS ARE FALSIFIABLE. Every other test on this path drives
 * a recording fake that hands back whatever its fixture names, so a column
 * deleted from the real select is invisible to all of them: restoring would
 * silently stop carrying the PM's angle with the whole suite green. Rendering
 * this through drizzle's real dialect is the only assertion that can see it,
 * which is the same reason `candidateRowsQuery` is its own function.
 */
export function restoreFindingQuery(
  db: CandidateDb,
  reportId: number,
  findingId: number,
) {
  return db
    .select({
      id: findingsTable.id,
      originalScreenshotPath: findingsTable.originalScreenshotPath,
      // Read for the same reason the candidate query reads it, and with the same
      // hazard: without this line the angle is undefined, undefined is falsy,
      // and restoring silently goes back to handing the PM a sideways picture.
      screenshotRotation: findingsTable.screenshotRotation,
    })
    .from(findingsTable)
    .where(
      and(
        eq(findingsTable.id, findingId),
        eq(findingsTable.reportId, reportId),
      ),
    )
    .for("update");
}

export type RestoreOutcome =
  | { ok: true; restoredPath: string }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "revision_conflict" };

/**
 * Put the frame the pipeline picked back.
 *
 * This exists because the product owner's instruction was to purge the
 * ALTERNATES, and the incumbent is not one of them. It came from a different
 * extraction pass, a one second window sampled eight times a second and reduced
 * to its sharpest, and it is not reproducible from a strip sampled once a second
 * across ten. Nobody decided to destroy it; an earlier design destroyed it as a
 * side effect of overwriting a file in place.
 *
 * So this reopens nothing he closed. The alternates stay gone. What comes back
 * is the one frame that was never his to purge, and it costs a pointer move
 * because the adopt path never touched it.
 */
export async function restoreOriginal(
  db: CandidateDb,
  args: {
    reportId: number;
    findingId: number;
    expectedRevision: number;
    userId: number | null;
    /**
     * Whether the recorded original is still a readable regular file inside the
     * tree. Checked because this is the one writer of `screenshot_path` in this
     * feature that would otherwise trust the database unconditionally: pointing
     * a delivered report at a path whose bytes are gone answers 200 and then
     * renders a broken image on every screen that shows it.
     */
    originalIsUsable: (candidate: string) => Promise<boolean>;
    /**
     * The same three as the adopt path, for the same reason: putting the
     * original back at the angle the PM is holding means writing a turned copy
     * of it, so this function performs a filesystem write for the first time and
     * needs the undo that goes with one.
     */
    readSource: ChooseArgs["readSource"];
    writeExclusive: ChooseArgs["writeExclusive"];
    withinRoot: ChooseArgs["withinRoot"];
    discardFrame?: ChooseArgs["discardFrame"];
  },
): Promise<RestoreOutcome> {
  // The report first, for the deadlock reason `chooseCandidate` gives above.
  const held = await lockReport(db, args.reportId);
  if (held.length === 0) return { ok: false, kind: "not_found" };

  const found = await restoreFindingQuery(db, args.reportId, args.findingId);

  const finding = found[0];
  if (!finding || !finding.originalScreenshotPath) {
    return { ok: false, kind: "not_found" };
  }

  // BEFORE the bump, like every other refusal on this path.
  if (!(await args.originalIsUsable(finding.originalScreenshotPath))) {
    return { ok: false, kind: "not_found" };
  }

  const bumped = await db
    .update(reportsTable)
    .set({
      revision: sql`${reportsTable.revision} + 1`,
      updatedAt: DB_NOW_NAIVE,
      updatedBy: args.userId,
    })
    .where(
      and(
        eq(reportsTable.id, args.reportId),
        eq(reportsTable.revision, args.expectedRevision),
      ),
    )
    .returning({ id: reportsTable.id });

  if (bumped.length === 0) return { ok: false, kind: "revision_conflict" };

  // THE ORIGINAL COMES BACK AT THE ANGLE THE PM IS HOLDING. The recorded
  // original is always an unturned picture, which is what makes this a turn of
  // it rather than a turn of something already turned. Restoring at zero instead
  // would hand back a sideways picture to a PM who had already said which way is
  // up, which is the same complaint this card is about, one path over.
  //
  // The destination it derives is the SAME NAME the finding's first direct turn
  // wrote, because both are that original at that angle. That is why the write
  // has to be the byte-comparing one: this collision is the ordinary case.
  let restored = finding.originalScreenshotPath;
  let owned: string[] = [];
  try {
    const turn = await carryTurn(
      finding.originalScreenshotPath,
      finding.screenshotRotation,
      false,
      args,
    );
    owned = turn.created;
    restored = turn.screenshotPath;

    await db
      .update(findingsTable)
      .set({
        screenshotPath: turn.screenshotPath,
        originalScreenshotPath: null,
        screenshotRotation: turn.screenshotRotation,
        unrotatedScreenshotPath: turn.unrotatedScreenshotPath,
      })
      .where(eq(findingsTable.id, args.findingId));
  } catch (err) {
    await discardCreated(owned, args.discardFrame);
    throw err;
  }

  // `chosen_at` IS DELIBERATELY LEFT ALONE, and an earlier version cleared it.
  //
  // Clearing it read as "undo the choice", and it undid three other things by
  // accident. The finding fell back to `expired`, so the surface apologised for
  // frames "released after seven days" one tap after the PM released them
  // themselves, which is the exact apology the fifth reason was added to
  // prevent, arriving one state later. It destroyed the only record that a
  // choice was ever made, which the column's own comment names as the drift
  // measurement that would tune the capture window, and it destroyed it
  // precisely for the findings where the automatic pick was contested. And it
  // made a lost response unrecoverable: a retry found nothing to restore and
  // answered 404 for an operation that had worked.
  //
  // What actually changed is the pointer, and `original_screenshot_path` going
  // null is what says there is nothing left to put back. The surface reads that
  // rather than inferring it from a reason.
  // The file the finding now POINTS AT, which is the turned copy whenever the PM
  // is holding an angle, not the untouched original it was derived from.
  return { ok: true, restoredPath: restored };
}

/**
 * Write the chosen frame under its new name, refusing to replace anything.
 *
 * `wx` is the whole point. The name is derived from a globally unique row id so
 * a collision should be impossible, and "should be impossible" is exactly the
 * class of assumption that ends with one finding's screenshot silently
 * overwriting another's. An exclusive create turns that into a failed request.
 *
 * EEXIST IS TOLERATED WHEN THE BYTES ALREADY MATCH, and that branch is not
 * defensive padding. The destination is deterministic, so an attempt that died
 * between this write and its commit leaves exactly this file behind, and every
 * later attempt would then be refused for ever by the guard meant to protect
 * it. Identical bytes mean the leftover IS what this call was about to write.
 * Different bytes mean something else owns the name, which is the case the
 * guard exists for and still throws.
 *
 * THE SOURCE IS OPENED WITH THE SAME REFUSAL THE SERVING ROUTE USES. A stored
 * path whose final component is a symlink is refused on the read side, and
 * adopting one here would let it through the back door and then serve it for
 * ever as a screenshot.
 */
export async function copyFrameExclusive(
  from: string,
  to: string,
): Promise<boolean> {
  const opened = await openRegularFile(from);
  if (!opened.ok) {
    throw new Error(`refusing to adopt a frame that is not a regular file`);
  }
  let bytes: Buffer;
  try {
    bytes = await opened.handle.readFile();
  } finally {
    await opened.handle.close();
  }

  try {
    await fs.writeFile(to, bytes, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      // A SHORT WRITE POISONS THE NAME FOR EVER otherwise. `ENOSPC` on a 10GB
      // disk can leave a truncated file behind and throw, and that leftover
      // then fails the byte-equality branch below on every later attempt, so
      // that one candidate becomes permanently unadoptable. Only this function
      // knows the write was its own, which is why the cleanup is here rather
      // than at the caller: a caller discarding on any throw would delete a
      // pre-existing file with different bytes, which is somebody else's.
      await fs.rm(to, { force: true }).catch(() => {});
      throw err;
    }
    const existing = await openRegularFile(to);
    if (!existing.ok) throw err;
    try {
      const already = await existing.handle.readFile();
      if (!already.equals(bytes)) throw err;
    } finally {
      await existing.handle.close();
    }
    // It was already there and it is byte-for-byte what this call would have
    // written, so the adoption can proceed. It is NOT this call's to remove.
    return false;
  }
}

/** Undo a frame this process wrote, when the write after it failed. */
export async function discardFrame(at: string): Promise<void> {
  await fs.rm(at, { force: true });
}
