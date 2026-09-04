import type { Request, RequestHandler } from "express";
import { reportWalkthroughReceipt } from "../lib/observability";

/**
 * What the walkthrough route has seen of its body so far. Attached to the
 * request by `markWalkthroughBody`, read by the receipt middleware and by
 * the error handler's client-abort branch.
 */
export interface WalkthroughBody {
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

function declaredLength(req: Request): number | null {
  const header = req.headers["content-length"];
  if (typeof header !== "string" || !/^\d+$/.test(header)) return null;
  return Number(header);
}

/**
 * Count the walkthrough body as it arrives. Placed IMMEDIATELY before
 * `upload.single` on the route, and nowhere else.
 *
 * WHY A LISTENER ON THE REQUEST AND NOT THE SOCKET'S BYTE COUNT. The socket
 * counts what the host's proxy sent over one reused upstream connection:
 * the read that carried the headers, whatever arrived while the session
 * lookup was awaited, chunk framing, and other people's requests. This
 * counts what the API consumed of THIS body, in the same unit as
 * Content-Length, for a completed body and an interrupted one alike.
 *
 * WHY IT IS SAFE NEXT TO MULTER. `on("data")` only schedules the stream to
 * flow on the next tick, and multer's `req.pipe(busboy)` attaches
 * synchronously in the same tick, so no chunk is delivered before both are
 * listening; `pipe` pauses the source under backpressure, which pauses it
 * for every listener. Anything async between this and `upload.single`
 * would break that argument, which is why the placement is fixed.
 */
export const markWalkthroughBody: RequestHandler = (req, _res, next) => {
  const body: WalkthroughBody = {
    startedAt: Date.now(),
    bytes: 0,
    reported: false,
  };
  req.walkthroughBody = body;
  req.on("data", (chunk: Buffer | string) => {
    body.bytes += chunk.length;
  });
  next();
};

/**
 * The body is complete: multer has stored the file. Placed IMMEDIATELY
 * after `upload.single`, BEFORE the handler validates anything, so a full
 * body the handler then refuses still counts as a body that arrived. That
 * is what makes the received count a denominator for the aborted one.
 */
export const reportWalkthroughBodyReceived: RequestHandler = (
  req,
  _res,
  next,
) => {
  const body = req.walkthroughBody;
  if (body && !body.reported) {
    body.reported = true;
    reportWalkthroughReceipt({
      outcome: "received",
      userId: req.user?.id,
      bytesReceived: body.bytes,
      bytesDeclared: declaredLength(req),
      elapsedMs: Date.now() - body.startedAt,
    });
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
  const body = req.walkthroughBody;
  if (!body || body.reported) return null;
  body.reported = true;
  const receipt = {
    bytesReceived: body.bytes,
    bytesDeclared: declaredLength(req),
  };
  reportWalkthroughReceipt({
    outcome: "aborted",
    userId: req.user?.id,
    ...receipt,
    elapsedMs: Date.now() - body.startedAt,
  });
  return receipt;
}
