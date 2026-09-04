import type { ErrorRequestHandler } from "express";
import { MulterError } from "multer";
import { OVERSIZED_WALKTHROUGH_MESSAGE } from "@workspace/video-upload";
import { MAX_PHOTO_BYTES } from "../lib/photo-normalizer";
import { noteWalkthroughBodyAborted } from "./walkthrough-body";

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
    err instanceof ClientAbortError ||
    (err instanceof Error && err.message === NON_VIDEO_REJECTION_MESSAGE) ||
    isBodyParserError(err)
  );
}

/**
 * The client went away before it finished sending its body.
 *
 * WHY THIS IS A CLASS AND NOT A MESSAGE MATCH. multer raises three different
 * plain `Error`s for a request that ends early: "Request error", "Request
 * aborted" and "Request closed" (`make-middleware.js`), and which one you get
 * depends on how the connection died. A direct socket destroy produces
 * "Request aborted"; a body cut short at a proxy can surface as either of the
 * others. Matching one string would be inert for the other two, silently, and
 * the thing it is meant to prevent would come back with nothing to show for it.
 * The comment at the top of this file already records that a message match on
 * a third party's string is a defect waiting to happen; this is the same trap
 * one file over.
 *
 * WHY IT EXISTS AT ALL. Until the upload screen gained a Stop control, a
 * cancelled upload was rare. It is now an ordinary thing a project manager does
 * on purpose, on the most used write path in the product. Untagged, every one
 * of them is logged at ERROR level as "Unhandled error" and handed to Sentry as
 * a 500, which is exactly the alert-flood-and-quota-burn failure this file
 * already fought once for oversized videos.
 */
export class ClientAbortError extends Error {
  readonly name = "ClientAbortError";
  constructor(cause: unknown) {
    super("The client closed the request before it finished sending");
    Object.setPrototypeOf(this, new.target.prototype);
    this.cause = cause;
  }
}

/**
 * Tag an error raised while the request body was still arriving and the socket
 * has gone. Registered BEFORE Sentry's error hand-off so both the capture
 * decision and the log level below see the typed error rather than the raw one.
 *
 * NARROW ON PURPOSE: it requires BOTH that the request was destroyed and that
 * its body was never fully read. A destroyed-but-complete request is an
 * ordinary response-side failure and stays loud. Without the second condition
 * this would be a way for any client to make a class of server error invisible
 * by hanging up.
 */
/** The storage failures the disk can raise mid-write. Closed on purpose. */
const DISK_FAULT_CODES = new Set([
  "ENOSPC",
  "EDQUOT",
  "EIO",
  "EROFS",
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
  "ENOENT",
]);

function isDiskFault(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && DISK_FAULT_CODES.has(code);
}

export const tagClientAbort: ErrorRequestHandler = (err, req, _res, next) => {
  if (err instanceof ClientAbortError) {
    next(err);
    return;
  }
  if (req.destroyed && !req.readableEnded) {
    next(new ClientAbortError(err));
    return;
  }
  next(err);
};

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
  //
  // A cancelled upload is recorded, and deliberately NOT at error level. It is
  // something a project manager did on purpose, so it belongs in the log as an
  // event rather than as a fault; leaving it at error means every Stop press
  // reads like an incident. This is the half `isClientFaultError` cannot do on
  // its own: that predicate gates only Sentry (see app.ts), while this line
  // runs for every error either way.
  if (err instanceof ClientAbortError) {
    // Counted here because this is the one place every interrupted
    // walkthrough body passes through, whatever ended it. The same numbers
    // ride on the log line so the count can be read from the host's logs.
    // Not counted when the body had already been refused: multer drains a
    // refused body before it errors, and a client that hangs up during that
    // drain is re-typed as an abort here. The server refused first, so it
    // is not an interrupted walkthrough, whatever the quarter reads.
    //
    // Nor when the server failed first: a storage error mid-write (a full
    // disk) carries one of a closed list of codes, and the client hanging up
    // during the drain that follows is not an interrupted walkthrough. The
    // list is closed on purpose: a socket reset carries a code too, and an
    // unknown code must COUNT, because an undercount is the direction in
    // which the count the decision record reads goes wrong silently.
    const cause = err.cause;
    const notTheClient =
      cause !== undefined && (isClientFaultError(cause) || isDiskFault(cause));
    const walkthrough = notTheClient ? null : noteWalkthroughBodyAborted(req);
    req.log.info(
      { err, ...(walkthrough ?? {}) },
      "Client closed the request before it finished",
    );
  } else {
    req.log.error({ err }, "Unhandled error");
  }

  // A streaming response (e.g. a PDF or image piped into res) may already have
  // sent headers; writing a JSON body now would throw. Hand back to Express's
  // default handler, which aborts the connection.
  if (res.headersSent) {
    next(err);
    return;
  }

  // Nothing is left to answer: the socket that would carry a response is the
  // one that went away. Ending here rather than falling through keeps a
  // cancelled upload out of the generic 500 branch, which would otherwise make
  // the everyday act of pressing Stop indistinguishable from a server fault in
  // any downstream count of 500s.
  if (err instanceof ClientAbortError) {
    res.end();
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
            : OVERSIZED_WALKTHROUGH_MESSAGE,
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
