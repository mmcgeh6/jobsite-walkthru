import type { Server } from "node:http";
import { MAX_WALKTHROUGH_BYTES } from "@workspace/video-upload";

/**
 * The slowest link a full-size walkthrough is allowed to arrive over, and the
 * total-request bound derived from it.
 *
 * Node bounds the time to receive an ENTIRE request, body included, at
 * `server.requestTimeout`, 300 seconds by default, and answers 408 and drops
 * the socket when it passes, checked on a 30 second interval. Measured on
 * Node 22: a body that is still actively arriving is not spared. A 500MiB
 * walkthrough on anything under about 14 Mbit/s therefore died at five
 * minutes with nothing in this repository naming the number, and the abort
 * count would have read every one of those as the field dropping the link.
 *
 * The floor is a decision, not a measurement: 2 Mbit/s is a weak jobsite
 * uplink, and a PM below it is better told to move than left waiting. The
 * bound follows from the cap and the floor, so raising the cap raises it.
 * `headersTimeout` keeps its default; the bound has to exceed it or Node
 * ignores it.
 */
export const MIN_UPLOAD_BITS_PER_SECOND = 2_000_000;

export const UPLOAD_REQUEST_TIMEOUT_MS = Math.ceil(
  (MAX_WALKTHROUGH_BYTES * 8 * 1000) / MIN_UPLOAD_BITS_PER_SECOND,
);

export function applyServerTimeouts(server: Server): void {
  server.requestTimeout = UPLOAD_REQUEST_TIMEOUT_MS;
}
