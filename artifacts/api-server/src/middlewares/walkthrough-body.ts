import type { Request, RequestHandler } from "express";
import { reportWalkthroughReceipt } from "../lib/observability";

/**
 * What the walkthrough route has seen of its body so far. Attached to the
 * request by `markWalkthroughBody`, read by the receipt middleware and by
 * the error handler's client-abort branch.
 */
export interface WalkthroughBody {
  /** A monotonic clock, so a host clock step cannot make the elapsed time negative. */
  startedAt: number;
  bytes: number;
  /** Exactly one receipt per request, whichever path reports first. */
  reported: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      walkthroughBody?: WalkthroughBody;
    }
  }
}

const NOT_A_FORM_UPLOAD = "Only multipart/form-data uploads are accepted";

function declaredLength(req: Request): number | null {
  const header = req.headers["content-length"];
  if (typeof header !== "string" || !/^\d+$/.test(header)) return null;
  return Number(header);
}

/**
 * Count the walkthrough body as it arrives. Placed IMMEDIATELY before
 * `upload.single` on the route, and nowhere else. The reasons the count
 * lives on the server and on the request rather than the socket are in
 * the decision record on interrupted uploads under docs/adr.
 *
 * WHY IT IS SAFE NEXT TO MULTER. `on("data")` only schedules the stream to
 * flow on the next tick, and multer's `req.pipe(busboy)` attaches
 * synchronously in the same tick, so no chunk is delivered before both are
 * listening; `pipe` pauses the source under backpressure, which pauses it
 * for every listener. Anything async between this and `upload.single`
 * would break that argument, which is why the placement is fixed.
 *
 * ONLY A MULTIPART REQUEST IS MARKED. multer passes any other content type
 * straight through without reading it, so a listener here would be the
 * only thing draining that body: an authenticated client could stream an
 * uncapped one for as long as the response timeout allows, counted as a
 * walkthrough. Unmarked, such a request is answered exactly as before.
 */
export const markWalkthroughBody: RequestHandler = (req, res, next) => {
  if (!req.is("multipart/form-data")) {
    // multer accepts any multipart/* and busboy then throws on a subtype it
    // cannot parse or on a missing boundary, which reached the generic 500
    // with the body unread until the total-request bound. A form the browser
    // built always has both; anything else is answered before multer.
    if (req.is("multipart/*")) {
      res.status(400).json({ error: NOT_A_FORM_UPLOAD });
      return;
    }
    next();
    return;
  }
  if (
    !/;\s*boundary=(?:"[^"]+"|[^;\s"]+)/i.test(
      req.headers["content-type"] ?? "",
    )
  ) {
    res.status(400).json({ error: NOT_A_FORM_UPLOAD });
    return;
  }
  const body: WalkthroughBody = {
    startedAt: performance.now(),
    bytes: 0,
    reported: false,
  };
  req.walkthroughBody = body;
  req.on("data", (chunk: Buffer | string) => {
    body.bytes += Buffer.isBuffer(chunk)
      ? chunk.length
      : Buffer.byteLength(chunk);
  });
  next();
};

function settle(
  req: Request,
  outcome: "received" | "aborted",
): { bytesReceived: number; bytesDeclared: number | null } | null {
  const body = req.walkthroughBody;
  if (!body || body.reported) return null;
  body.reported = true;
  const counts = {
    bytesReceived: body.bytes,
    bytesDeclared: declaredLength(req),
  };
  reportWalkthroughReceipt({
    outcome,
    userId: req.user?.id,
    ...counts,
    elapsedMs: Math.round(performance.now() - body.startedAt),
  });
  return counts;
}

/**
 * The body is complete and multer has stored the file. Placed IMMEDIATELY
 * after `upload.single`, BEFORE the handler validates anything, so a full
 * body the handler then refuses still counts as a body that arrived. That
 * is what makes the received count a denominator for the aborted one.
 *
 * `req.file` is the evidence. A multipart body with no video part reaches
 * here too, and counting it would let a request with nothing in it enter
 * the denominator and the monitoring quota. The same numbers go on the log
 * line so the count survives a dropped event.
 */
export const reportWalkthroughBodyReceived: RequestHandler = (
  req,
  _res,
  next,
) => {
  if (req.file) {
    const counts = settle(req, "received");
    if (counts) req.log.info(counts, "Walkthrough body received");
  }
  next();
};

/**
 * The client went away before the body finished. Called from the error
 * handler's client-abort branch, for every request; it does nothing unless
 * this request was marked as a walkthrough body, which is what keeps the
 * photo upload and every other route out of the count without naming a
 * path. Returns what it reported so the log line can carry the same numbers.
 */
export function noteWalkthroughBodyAborted(
  req: Request,
): { bytesReceived: number; bytesDeclared: number | null } | null {
  return settle(req, "aborted");
}
