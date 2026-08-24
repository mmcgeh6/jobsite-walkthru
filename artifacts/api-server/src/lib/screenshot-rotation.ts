import path from "path";
import sharp from "sharp";

/**
 * Turning a finding's picture the right way up, at SAVE time, into a new file.
 *
 * A project manager who turns the phone sideways part way through a walkthrough
 * gets sideways screenshots, and the extraction is faithful when that happens:
 * the video really is sideways there. Measured 2026-08-23 across five real
 * walkthroughs, one has such a stretch and 2 of its 15 findings came back on
 * their side. The general contractor receives the picture lying down.
 *
 * WHY THE BYTES MOVE RATHER THAN A FLAG. The first design for this stored an
 * angle and turned the image on the way out, in the file serve route and in the
 * PDF renderer. It does not survive contact with this repository, in four
 * separate ways, and each one is worth keeping written down because each one
 * looks like a detail until it is the defect:
 *
 *  - `screenshot_url` is built from the file's BASENAME. Leaving the stored path
 *    alone makes that string byte-identical across a rotation, React never
 *    touches `src`, and the browser keeps painting the picture it already
 *    decoded. This exact design was tried and rejected once already for the
 *    frame picker, which is why `chosenScreenshotName` exists; the docblock in
 *    `frame-picker.test.tsx` records it as "the PM saw nothing change after an
 *    irreversible action". A new file gets a new name, so the URL moves for
 *    free.
 *  - `pdf-layout-version.ts` states as a bounded guarantee that its digest may
 *    exclude sharp because sharp "normalises a photo long before the render, and
 *    the file they produced is already on disk by then". Turning the image
 *    inside the renderer makes that sentence false, and a ranged sharp bump
 *    would then change what a report looks like while the digest that decides
 *    whether stored PDFs are stale stands perfectly still.
 *  - Frames are written at the video's native resolution with no downscale, and
 *    the report screen asks for every finding's picture at once. Turning on
 *    serve makes one page load a dozen simultaneous full resolution decodes on
 *    one instance, with libvips sizing its thread pool from a CPU count that
 *    over-reports inside a container, which is a trap already recorded here for
 *    ffmpeg.
 *  - THE ONE THAT DECIDES IT. Migrations run before the new image goes live, so
 *    old code serves rows that already carry a rotation, and a rollback puts it
 *    back. Old code turning nothing would render an unrotated PDF under the
 *    CURRENT revision and deliver it; delivery eligibility is tracked by
 *    revision, so a later correction that changed only the renderer would never
 *    re-send it and the contractor would keep the wrong document for good. With
 *    the rotation already in the bytes that `screenshot_path` names, code that
 *    has never heard of this feature is correct anyway.
 *
 * So this module has exactly one job: given a source file and an angle, produce
 * the turned file, deterministically. Everything about WHEN is the route's.
 */

/**
 * The only angles that exist. A quarter turn covers a phone rolled either way
 * and upside down, and nothing else is reachable from a control that turns the
 * picture one step per tap.
 *
 * `0` is in the list because it is a real request: it is how a PM undoes a
 * rotation, and the route answers it by pointing the finding back at the file
 * the rotation came from rather than by turning anything.
 */
export const ROTATIONS = [0, 90, 180, 270] as const;

export type Rotation = (typeof ROTATIONS)[number];

export function isRotation(value: unknown): value is Rotation {
  return (ROTATIONS as readonly unknown[]).includes(value);
}

/**
 * Quality for the re-encode.
 *
 * NOT sharp's default, which is 80. Frames arrive from ffmpeg at `-q:v 2` and
 * manual photos are normalised at 85, so a rotated picture left on the default
 * would be visibly softer than the unrotated ones beside it, on the one finding
 * a PM went out of their way to make legible. 85 matches the manual photo path
 * so the two sources of a turned picture agree.
 */
export const ROTATED_JPEG_QUALITY = 85;

/**
 * Where the turned copy goes, derived rather than invented.
 *
 * DETERMINISTIC, and that is load-bearing twice over. A retry of a request that
 * already did the work lands on the same name, so an exclusive create finding
 * the file already there means "this attempt is a repeat", not "somebody else's
 * picture is in the way". And an angle a finding has been turned to before is
 * reachable again without a second encode.
 *
 * The angle is IN the name, so the four possible files for one screenshot never
 * collide, and reading a directory tells you which angles exist.
 */
export function rotatedScreenshotName(
  sourcePath: string,
  rotation: Rotation,
): string {
  const base = path.basename(sourcePath, path.extname(sourcePath));
  return `${base}_r${rotation}.jpg`;
}

/**
 * The turned bytes, as a buffer.
 *
 * Buffer rather than a path so the caller decides where it lands and can undo
 * that decision; `toFile` would make the write and the naming one act, and the
 * write has to be an exclusive create the caller can roll back.
 *
 * `.rotate(n)` is CLOCKWISE in sharp, matching the direction the control
 * describes. Getting that backwards produces a picture that is wrong by 180
 * degrees for two of the four angles and correct for the other two, which is
 * exactly the kind of defect that reads as fine in source and only a decoded
 * pixel disagrees with.
 */
export async function rotateJpeg(
  source: Buffer,
  rotation: Rotation,
): Promise<Buffer> {
  if (rotation === 0) return source;
  return await sharp(source)
    .rotate(rotation)
    .jpeg({ quality: ROTATED_JPEG_QUALITY })
    .toBuffer();
}

/**
 * The write, with the same shape and the same order as the frame chooser.
 *
 * The database and the filesystem work are injected rather than imported so the
 * suite can reach every branch without a Postgres, which is the arrangement
 * `frame-candidates.ts` uses for the same reason.
 */
export type RotateRefusalKind = "not_found" | "gone" | "revision_conflict";

export type RotateOutcome =
  | {
      ok: true;
      /** True when the finding was ALREADY at this angle: a retry, not a change. */
      repeat: boolean;
      newScreenshotPath: string;
      previousScreenshotPath: string;
    }
  | { ok: false; kind: RotateRefusalKind };

export class RotateRollback extends Error {
  constructor(readonly kind: RotateRefusalKind) {
    super(kind);
  }
}

/**
 * Turn an escaped sentinel back into an outcome. CALLED OUTSIDE
 * `db.transaction`, never inside it: a sentinel caught within its own callback
 * never crosses the transaction boundary, so the writes it was raised to undo
 * commit anyway. That defect survived three review rounds on the frame chooser
 * and is the single easiest thing to reintroduce here.
 */
export function rotateRefusalFromRollback(err: unknown): RotateOutcome {
  if (err instanceof RotateRollback) return { ok: false, kind: err.kind };
  throw err;
}

export interface RotateArgs {
  reportId: number;
  findingId: number;
  rotation: Rotation;
  expectedRevision: number;
  userId: number | null;
  /** The bytes, or null when the file this finding names is gone. */
  readSource: (filePath: string) => Promise<Buffer | null>;
  /** True if THIS call created the file; false if it was already there. */
  writeExclusive: (filePath: string, bytes: Buffer) => Promise<boolean>;
  discard: (filePath: string) => Promise<void>;
  withinRoot: (filePath: string) => Promise<boolean>;
}

interface RotateFindingRow {
  screenshotPath: string | null;
  screenshotRotation: number;
  unrotatedScreenshotPath: string | null;
}

export interface RotateDb {
  lockReport: (reportId: number) => Promise<Array<{ id: number }>>;
  lockFinding: (
    reportId: number,
    findingId: number,
  ) => Promise<RotateFindingRow[]>;
  bumpReport: (
    reportId: number,
    expectedRevision: number,
    userId: number | null,
  ) => Promise<Array<{ id: number }>>;
  setRotation: (
    findingId: number,
    reportId: number,
    next: {
      screenshotPath: string;
      screenshotRotation: number;
      unrotatedScreenshotPath: string | null;
    },
  ) => Promise<Array<{ id: number }>>;
}

export async function rotateScreenshot(
  db: RotateDb,
  args: RotateArgs,
): Promise<RotateOutcome> {
  const { reportId, findingId, rotation } = args;

  // 0. THE REPORT FIRST, as a bare lock. Every other write in this product
  //    takes the report's row before a finding's, and a transaction reversing
  //    that deadlocks against an ordinary finding edit arriving at the same
  //    moment. Postgres picks which side to abort and it may pick this one,
  //    half way through, after a file has been written.
  const held = await db.lockReport(reportId);
  if (held.length === 0) return { ok: false, kind: "not_found" };

  // 1. BOTH IDS, matched together. Without the report term any report's URL
  //    could turn any finding's picture, which is the same rule the delete and
  //    the patch state for themselves.
  const rows = await db.lockFinding(reportId, findingId);
  const finding = rows[0];
  if (!finding) return { ok: false, kind: "not_found" };

  // A finding whose extraction failed has nothing to turn. Refused rather than
  // accepted as a no-op: accepting would bump the revision, rebuild the PDF and
  // re-deliver a byte-for-byte identical document to the contractor for a
  // change that could not happen.
  if (finding.screenshotPath === null) return { ok: false, kind: "not_found" };

  // 2. ALREADY THERE. Answered before the revision is even looked at, and that
  //    ordering is the contract: on a jobsite the request usually arrives and
  //    the response is what gets lost, so the retry carries a revision that its
  //    own predecessor moved. Checking the revision first would refuse the
  //    retry of an operation that worked.
  if (finding.screenshotRotation === rotation) {
    return {
      ok: true,
      repeat: true,
      newScreenshotPath: finding.screenshotPath,
      previousScreenshotPath: finding.screenshotPath,
    };
  }

  // 3. THE GUARDED BUMP, before anything is written, with the concurrency check
  //    in the WHERE rather than as a read-then-compare. Matching zero rows IS
  //    the conflict. Returning here is safe precisely because this is the first
  //    write: past this line a refusal has to be THROWN.
  const bumped = await db.bumpReport(
    reportId,
    args.expectedRevision,
    args.userId,
  );
  if (bumped.length === 0) return { ok: false, kind: "revision_conflict" };

  // The picture the current angle was derived FROM, which for an untouched
  // finding is the picture itself. Every angle is one encode from this file, so
  // turning 90 then 180 does not stack two re-encodes, and 0 is this file
  // exactly rather than three more turns.
  const source = finding.unrotatedScreenshotPath ?? finding.screenshotPath;

  const sourceBytes = await args.readSource(source);
  // The row names a file that is not on disk. The caller was not wrong, so this
  // is not a 404: the picture they were looking at was real.
  if (sourceBytes === null) throw new RotateRollback("gone");

  if (rotation === 0) {
    // Putting it back is a pointer move, not a turn. That is what makes "a
    // picture nobody turned is byte-identical" survive a turn and an undo.
    const restored = await db.setRotation(findingId, reportId, {
      screenshotPath: source,
      screenshotRotation: 0,
      unrotatedScreenshotPath: null,
    });
    if (restored.length === 0) throw new RotateRollback("not_found");
    return {
      ok: true,
      repeat: false,
      newScreenshotPath: source,
      previousScreenshotPath: finding.screenshotPath,
    };
  }

  const destination = path.join(
    path.dirname(source),
    rotatedScreenshotName(source, rotation),
  );
  // The destination is derived from a stored path, so it inherits whatever that
  // column holds. Checked against the screenshots root before the first byte is
  // written, the same way the frame chooser checks its own.
  if (!(await args.withinRoot(destination))) {
    throw new RotateRollback("not_found");
  }

  const rotated = await rotateJpeg(sourceBytes, rotation);

  // Exclusive, and a file already there is TOLERATED rather than an error. The
  // name is deterministic, so the only things that can have written it are a
  // previous visit to this same angle or an attempt that died before it
  // committed; both hold the same bytes. `created` is tracked so the undo below
  // removes only what this call is responsible for.
  const created = await args.writeExclusive(destination, rotated);

  // A TRY RATHER THAN A `.catch` ON THE CALL, so the undo does not depend on
  // what the caller's object happens to implement. Measured on the installed
  // drizzle 0.45.2: `PgUpdateBase` does extend `QueryPromise` and DOES carry
  // `.catch`, so the chained form works against the real driver. It does not
  // work against a caller that hands back a bare thenable, which is what an
  // injected fake naturally is, and a rollback path that only runs for some
  // implementations of the interface is not one worth having.
  let updated: Array<{ id: number }>;
  try {
    updated = await db.setRotation(findingId, reportId, {
      screenshotPath: destination,
      screenshotRotation: rotation,
      unrotatedScreenshotPath: source,
    });
  } catch (err) {
    if (created) await args.discard(destination);
    throw err;
  }

  if (updated.length === 0) {
    if (created) await args.discard(destination);
    throw new RotateRollback("not_found");
  }

  return {
    ok: true,
    repeat: false,
    newScreenshotPath: destination,
    previousScreenshotPath: finding.screenshotPath,
  };
}
