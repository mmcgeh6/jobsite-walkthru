import type { ErrorRequestHandler } from "express";
import { MulterError } from "multer";

// The fileFilter rejects non-video uploads with this exact message, defined at
// artifacts/api-server/src/routes/reports.ts. The two MUST stay in sync: if that
// string changes, this match falls through to a generic 500. The durable fix is
// a typed error class on the filter — see plans/003 maintenance notes.
const NON_VIDEO_REJECTION_MESSAGE = "Only video files are accepted";

/**
 * Express 5 error-handling middleware. Converts errors that escape a route's own
 * try/catch into the documented ErrorResponse shape ({ error: string }) instead
 * of Express's default HTML page (which also leaks a stack trace outside prod).
 * Must be registered LAST, after the routes — Express only routes errors to a
 * four-argument middleware declared after the routes that produce them.
 *
 * 500 responses carry a fixed, generic message on purpose: unexpected errors
 * hold database strings, file paths, and upstream API detail that must not cross
 * the network. The real detail stays in the log.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  // Log first so a failure is recorded even on the streaming path below, where
  // we can't own the response. Runs at most once per request — the branches
  // below are terminal.
  req.log.error({ err }, "Unhandled error");

  // A streaming response (e.g. a PDF or image piped into res) may already have
  // sent headers; writing a JSON body now would throw. Hand back to Express's
  // default handler, which aborts the connection.
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({ error: "Video exceeds the 500MB upload limit" });
      return;
    }
    res.status(400).json({ error: err.message });
    return;
  }

  if (err instanceof Error && err.message === NON_VIDEO_REJECTION_MESSAGE) {
    res.status(400).json({ error: err.message });
    return;
  }

  res.status(500).json({ error: "Internal server error" });
};
