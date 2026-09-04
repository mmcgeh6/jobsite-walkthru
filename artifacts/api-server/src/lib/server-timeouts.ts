import type { Server } from "node:http";
import type { Express } from "express";
import { MAX_WALKTHROUGH_BYTES } from "@workspace/video-upload";

/**
 * The slowest link a full-size walkthrough is allowed to arrive over, and the
 * total-request bound derived from it.
 *
 * Node bounds the time to receive an ENTIRE request, body included, at
 * `server.requestTimeout`, 300 seconds by default, checked on a 30 second
 * interval, and answers 408 and drops the socket when it passes. Measured on
 * Node 22 with a probe: a body still actively arriving is not spared. Behind
 * the host's proxy that means a 500MiB walkthrough on anything under about
 * 14 Mbit/s would die at five minutes with nothing in this repository naming
 * the number, and the abort count would read each one as the field dropping
 * the link. The proxy's own behaviour is verified by the production check
 * in the decision record on interrupted uploads, not here.
 *
 * The floor is a decision, not a measurement: 2 Mbit/s is a weak jobsite
 * uplink, and a PM below it is better told to move than left waiting. The
 * bound follows from the cap and the floor, so raising the cap raises it.
 * `headersTimeout` keeps its default; the bound has to exceed it or Node
 * ignores it. It is process-wide, so every route's body has this window;
 * the cost of that is written in the decision record.
 */
export const MIN_UPLOAD_BITS_PER_SECOND = 2_000_000;

/**
 * On top of the transfer time: the multipart framing and the text fields
 * around the video, and Node's 30 second check interval, which can fire up
 * to a full interval late, never early. A minute covers both with room.
 */
export const UPLOAD_TIMEOUT_MARGIN_MS = 60_000;

export const UPLOAD_REQUEST_TIMEOUT_MS =
  Math.ceil((MAX_WALKTHROUGH_BYTES * 8 * 1000) / MIN_UPLOAD_BITS_PER_SECOND) +
  UPLOAD_TIMEOUT_MARGIN_MS;

/**
 * The only way this API listens. The bound is applied inside the call that
 * creates the server, so a listen without it cannot be written in `index.ts`
 * by accident; the test pins both the value on a real server and that
 * `index.ts` calls nothing else.
 */
export function startServer(
  app: Express,
  port: number,
  onListening: (err?: Error) => void,
): Server {
  const server = app.listen(port, onListening);
  server.requestTimeout = UPLOAD_REQUEST_TIMEOUT_MS;
  return server;
}
