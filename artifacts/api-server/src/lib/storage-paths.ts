import fs from "fs";
import path from "path";

// Durable working files (uploaded videos, screenshots, servable PDFs) live under
// DATA_DIR so a redeploy does not wipe them. On Render that is the mounted disk
// at /var/data; locally it falls back to the working directory. Moving these to
// object storage is what has to happen if the pipeline is ever split into its
// own service, since a Render disk mounts to exactly one service (ADR 0001
// R5/R12, card 86bb0vjr4).
export const DATA_DIR = process.env.DATA_DIR ?? process.cwd();
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
export const SCREENSHOTS_DIR = path.join(UPLOADS_DIR, "screenshots");
export const PDFS_DIR = path.join(UPLOADS_DIR, "pdfs");

// Uploaded videos waiting for, or in the middle of, processing.
//
// Deliberately NOT os.tmpdir(), which is where multer used to put them. A job
// now outlives the request that created it, so the video has to survive a
// restart; on Render the OS temp directory and the mounted disk are different
// filesystems with different lifetimes. Writing here directly also avoids
// moving the file afterwards, which would hit EXDEV on a cross-device rename.
//
// These are up to 500MB each on a 10GB disk. The runner deletes a job's video
// the moment that job SUCCEEDS; a failed one is kept so a project manager can
// retry it, bounded by the byte budget in `failed-video-retention.ts` rather
// than by the row's status. This comment said "any terminal state" until the
// retry control existed.
export const VIDEOS_DIR = path.join(UPLOADS_DIR, "videos");

// Where multer lands a manually uploaded photo, before it has been identified.
//
// A staging area, NOT where the photo ends up. multer writes the client's bytes
// under a random name with no extension and no idea what they are; only after
// photo-normalizer.ts has read the magic bytes, decoded whatever it found and
// re-encoded it as a JPEG does the result move under SCREENSHOTS_DIR. Keeping
// the unidentified copy out of the screenshots tree means nothing that serves or
// renders a screenshot can ever reach a file this server has not vouched for.
//
// Every request deletes its own staging file, on the success path and on all
// four rejection paths.
export const PHOTO_STAGING_DIR = path.join(UPLOADS_DIR, "photo-staging");

[UPLOADS_DIR, SCREENSHOTS_DIR, PDFS_DIR, VIDEOS_DIR, PHOTO_STAGING_DIR].forEach(
  (dir) => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  },
);

/**
 * Where a report's manually uploaded photos live.
 *
 * A sibling of the `report_<uuid>` directories the generation pipeline creates,
 * and deliberately not the same one. The pipeline names its directory before the
 * report row exists, so it uses a UUID; here the report id is already known and
 * is itself unique, which makes the location derivable rather than something to
 * look up from a neighbouring finding's stored path.
 *
 * Created on demand by the caller, not here. storage-paths only mkdirs at MODULE
 * LOAD, so anything depending on a directory that appears later has to make it
 * itself.
 */
export function manualPhotoDir(reportId: number): string {
  return path.join(SCREENSHOTS_DIR, `report_manual_${reportId}`);
}
