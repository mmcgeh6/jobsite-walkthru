import type { ErrorRequestHandler } from "express";
import { MulterError } from "multer";
import { MAX_WALKTHROUGH_LABEL } from "@workspace/video-upload";
import { MAX_PHOTO_BYTES } from "../lib/photo-normalizer";

// The fileFilter rejects non-video uploads with this exact message, defined at
// artifacts/api-server/src/routes/reports.ts. The two MUST stay in sync: if that
// string changes, this match falls through to a generic 500. The durable fix is
// a typed error class on the filter — see plans/003 maintenance notes.
const NON_VIDEO_REJECTION_MESSAGE = "Only video files are accepted";

/**
 * The client-fault classification this handler answers 400 for, exported so
 * Sentry's error hand-off (app.ts) skips exactly the same set — an oversized
 * jobsite video or a malformed body is the PM's everyday input, not a server
 * incident, and capturing each one would drown real errors and burn quota
 * (the failure mode measured on FEP). Keep this and the branches below in
 * lockstep: a case added there without updating this predicate starts
 * alerting on user mistakes again.
 */
export function isClientFaultError(err: unknown): boolean {
  return (
    err instanceof MulterError ||
    (err instanceof Error && err.message === NON_VIDEO_REJECTION_MESSAGE) ||
    isBodyParserError(err)
  );
}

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
      // Branched on the multipart FIELD NAME, not on the route, because this
      // handler never sees which route threw. There are two uploads with two
      // very different limits, and before this branch existed a PM whose 30MB
      // photo was refused would have been told "Video exceeds the 500MB upload
      // limit", which is wrong about the file, wrong about the number, and
      // unactionable.
      //
      // `field` is structural rather than a message string, so unlike the
      // NON_VIDEO_REJECTION_MESSAGE coupling above it cannot drift silently:
      // renaming the form field breaks the upload itself long before it
      // reaches here.
      res.status(400).json({
        error:
          err.field === "photo"
            ? `Photo exceeds the ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))}MB upload limit`
            : `Video exceeds the ${MAX_WALKTHROUGH_LABEL} upload limit`,
      });
      return;
    }
    res.status(400).json({ error: err.message });
    return;
  }

  if (err instanceof Error && err.message === NON_VIDEO_REJECTION_MESSAGE) {
    res.status(400).json({ error: err.message });
    return;
  }

  // body-parser (express.json / express.urlencoded) rejects a body it cannot
  // read by throwing an error tagged with an `entity.*` / `request.*` type.
  // Without this branch every one of them lands on the 500 below, so a client
  // sending `{"summary":` gets told the server broke when in fact the request
  // did. The PATCH routes document a 400 for a malformed body, and this is what
  // makes that true.
  //
  // All of them answer 400, including entity.too.large, whose textbook code is
  // 413. Every case means the same thing to a caller ("we could not read what
  // you sent"), 400 is documented on every route in this API that takes a body,
  // and the 10MB limit is unreachable from our own UI, where the longest field
  // is capped at 5000 characters. Precision that no client can act on is not
  // worth an undocumented status code.
  if (isBodyParserError(err)) {
    res.status(400).json({ error: "Malformed request body" });
    return;
  }

  res.status(500).json({ error: "Internal server error" });
};

/**
 * Recognise a body-parser rejection without importing body-parser's internals.
 *
 * Matched on the `type` tag rather than on `err.status`, because plenty of
 * unrelated libraries attach a `status` to an error and a generic "has a 4xx
 * status" check would quietly start swallowing those into a 400 as
 * dependencies change.
 */
function isBodyParserError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const type = (err as { type?: unknown }).type;
  return (
    typeof type === "string" &&
    (type.startsWith("entity.") || type.startsWith("request."))
  );
}
