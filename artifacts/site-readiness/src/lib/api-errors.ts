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
 * Did this fail because the session is not valid?
 *
 * The one distinction the auth gate turns on: a 401 is the server ANSWERING
 * "you are not signed in", which is different in kind from never having reached
 * it. Treating the two the same is what signs a project manager out of the
 * field when their signal drops for a second.
 *
 * MOVED HERE FROM `lib/auth.tsx`, where it read `.status` off the error itself
 * and was the fifth private copy of the reader this file exists to prevent. Its
 * two callers, both the 401 cascade in `App.tsx`, now read it from here.
 */
export function isUnauthorized(error: unknown): boolean {
  return statusOf(error) === 401;
}

/**
 * Did this fail without the server answering at all?
 *
 * No status means the request never completed: DNS, a dropped LTE connection, a
 * CORS failure, or our own deadline expiring. The distinction a sign in screen
 * needs, because "we could not reach anything" and "your password is wrong"
 * call for opposite actions and read identically at arm's length otherwise.
 *
 * Deliberately the same test `shouldRetryQuery` makes, from the same reader, so
 * "worth retrying" and "worth blaming the signal for" cannot drift apart.
 */
export function isTransportFailure(error: unknown): boolean {
  return error != null && statusOf(error) === undefined;
}

/**
 * Did this fail because we stopped waiting for it?
 *
 * Read by NAME rather than with `instanceof`, which is this file's rule and not
 * a shortcut: everything else here reads structurally so a second copy of the
 * client module, or a bundler that splits it, cannot make the check quietly
 * answer false. The class is exported now, so `instanceof` would compile; it
 * would just be the fragile spelling.
 */
export function isRequestTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { name?: unknown }).name === "RequestTimeoutError";
}

/**
 * Did the server answer, but fail on its own side?
 *
 * Separated from a 4xx because the two need opposite words. A 4xx is an answer
 * about the request, and this API's are specific enough to show as they are. A
 * 5xx arrives here as "Login failed", which tells a PM nothing they can act on.
 */
export function isServerError(error: unknown): boolean {
  const status = statusOf(error);
  return status !== undefined && status >= 500;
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

/**
 * The stable reason a refusal carried, or undefined if it carried none.
 *
 * Read off `data`, which is where the generated client parks the parsed body of
 * a failed response. STRUCTURALLY, like `statusOf` above and for the same
 * reason: the client does not re-export its error class.
 *
 * A refusal that says why is not the same as one that does not, and the
 * difference matters most where the status alone is ambiguous. The re-filing
 * route answers 404 for three different things (the report is gone, the
 * destination jobsite is gone, or this bundle is newer than the server it
 * reached) and 409 for four, and a caller shown "check your connection" for any
 * of them is being told something untrue: the request arrived, the server
 * decided, and it said which decision it made.
 *
 * Callers must tolerate a reason they have not heard of. A deployed bundle
 * outlives the server it talks to in this product, in both directions, so an
 * unknown value has to fall through to the generic sentence rather than render
 * nothing.
 */
export function reasonOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const data = (error as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return undefined;
  const reason = (data as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : undefined;
}
