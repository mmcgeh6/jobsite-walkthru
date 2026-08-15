/**
 * What a failed request actually was, read off the error the generated client
 * throws.
 *
 * Read STRUCTURALLY rather than by importing the client's ApiError, which
 * `@workspace/api-client-react` does not re-export. That is the reason these
 * are three-line functions rather than an instanceof check.
 *
 * They live here rather than beside their first caller because the copies
 * drifted apart the moment there were two. `report-editors.tsx` and
 * `delete-report.tsx` each held a byte-identical private `isConflict`, neither
 * exported, so a fix to one (reading a nested `response.status`, handling a
 * non-object error) would have left the other answering "check your connection"
 * on a 409 and nothing would have failed. Raised by review, which also pointed
 * out that the comment deferring the cleanup to "whichever card next touches
 * both" described a trigger nothing would ever pull.
 */

/**
 * The status a failed request carried, or undefined if it carried none.
 *
 * ONE READER, because this file exists for exactly the reason a second one
 * would be wrong: its own docstring records that the private copies "drifted
 * apart the moment there were two". A fourth private copy was added alongside
 * the retry policy and folded back in here. Anything that hardens this read
 * later (a nested `response.status`, a non-object error) now reaches every
 * caller instead of three of four.
 */
export function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

/**
 * Did this fail because somebody else got there first?
 *
 * A 409 needs different words from a 500: the request was fine, the document
 * simply moved. On a delete it also covers "already gone", because the routes
 * that guard on a revision cannot tell the two apart.
 */
export function isConflict(error: unknown): boolean {
  return statusOf(error) === 409;
}

/**
 * Did this fail because the thing is not there?
 *
 * Not a fault the PM caused and not a connection problem: either the row is
 * already gone, or this bundle is newer than the API it reached. Both need
 * "reload", not "check your connection".
 */
export function isNotFound(error: unknown): boolean {
  return statusOf(error) === 404;
}
