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
// These are up to 500MB each on a 10GB disk, so the runner deletes a job's video
// the moment that job reaches a terminal state.
export const VIDEOS_DIR = path.join(UPLOADS_DIR, "videos");

[UPLOADS_DIR, SCREENSHOTS_DIR, PDFS_DIR, VIDEOS_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});
