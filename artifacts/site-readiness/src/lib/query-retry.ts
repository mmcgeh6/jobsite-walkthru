/**
 * Whether a failed query is worth sending again.
 *
 * THE DEFECT THIS FIXES, measured against a running server. Opening a report
 * that no longer exists showed "LOADING REPORT DATA..." for 7.1 SECONDS and
 * sent FOUR requests, the first plus three retries, to an endpoint that had
 * already answered 404 on the first one. React Query's default is `retry: 3` with exponential backoff, and this
 * app set no default at all, so 1s + 2s + 4s of pretending to load stood
 * between a project manager and being told the link was dead. On a job site
 * with a weak signal that wait gets longer, not shorter.
 *
 * A 404 IS AN ANSWER, NOT A FAILURE TO REACH THE SERVER. So is a 403, a 400 and
 * a 401. Repeating the request cannot change any of them, and the only thing
 * the repetition buys is a progress indicator over a decision already made.
 *
 * TWO 4xx CODES ARE STILL RETRIED, and leaving them out would be the easy
 * mistake. 408 (Request Timeout) and 429 (Too Many Requests) are the server
 * saying "not now" rather than "no", and both are conventionally retryable.
 * Neither is issued by this API today; they are here because the rule is about
 * what the status MEANS, and a future proxy or rate limiter can emit them
 * without anyone revisiting this file.
 *
 * Anything without a status is a transport failure (DNS, a dropped LTE
 * connection, a CORS error) and is exactly what retrying exists for.
 *
 * WITH ONE EXCEPTION, ADDED LATER AND EASY TO READ AS AN INCONSISTENCY. A
 * deadline expiry from `customFetch` also carries no status, and it is NOT
 * retried. A deadline is a decision that has already waited out the transport's
 * own retries, so sending it again buys no new information; what it does buy is
 * a wait multiplied by the retry count. Measured on the session probe: a 6
 * second budget under the default policy of three retries with 1s + 2s + 4s of
 * backoff is `4 x 6 + 7`, a 31 second spinner in place of a 6 second one. The
 * person is better served by being told quickly and given a button.
 *
 * The status is read through `lib/api-errors.ts`, not with a private copy of
 * the same three lines. That module exists because these readers drifted the
 * moment there were two of them, and its docstring says so; adding a fourth
 * while pointing at it would have been the joke writing itself.
 */
import { isRequestTimeout, statusOf } from "./api-errors";

export const MAX_QUERY_RETRIES = 3;

/** 4xx codes that mean "not now" rather than "no". */
const RETRYABLE_CLIENT_ERRORS = new Set([408, 429]);

/**
 * A client error the server has already decided: retrying sends the same
 * request and gets the same answer.
 */
export function isSettledClientError(error: unknown): boolean {
  const status = statusOf(error);
  if (status === undefined) return false;
  return status >= 400 && status < 500 && !RETRYABLE_CLIENT_ERRORS.has(status);
}

/**
 * Is this query trying again after a failure, with nothing to show meanwhile?
 *
 * THE TRAP THIS EXISTS FOR, and it defeats the obvious spelling. React Query's
 * fetch reducer clears `error` and puts a query with no data back to `pending`
 * the moment a refetch starts. Read out of the INSTALLED
 * `@tanstack/query-core@5.100.9`, because the shorter spelling that is easy to
 * quote from memory (`!state.dataUpdatedAt`) is the v4 one and is not in this
 * dependency:
 *
 *   // query.js, the "fetch" case, via fetchState()
 *   ...(data === void 0 && { error: null, status: "pending" })
 *
 * So a panel rendered on `isError` UNMOUNTS ITSELF the instant its own Retry is
 * pressed. What the PM sees is the failure vanishing and a loading state
 * appearing, with no way to tell whether their tap did anything; what a
 * keyboard or screen reader user gets is focus dropped to `<body>`, because the
 * button they pressed went with the panel. Then it comes back, and it looks
 * like the screen flickered.
 *
 * `errorUpdateCount` is the part that survives the reset, which is why the
 * question cannot be answered from `isError` alone. Measured, not reasoned
 * about: the tests for all five Retry surfaces failed on this before it existed.
 */
export function isRetryingAfterFailure(query: {
  isPending: boolean;
  errorUpdateCount: number;
}): boolean {
  return query.isPending && query.errorUpdateCount > 0;
}

/**
 * The retry predicate React Query calls. Signature is theirs: it is handed the
 * number of failures SO FAR, so `failureCount < MAX` allows that many retries
 * after the first attempt.
 */
export function shouldRetryQuery(
  failureCount: number,
  error: unknown,
): boolean {
  if (isSettledClientError(error)) return false;
  if (isRequestTimeout(error)) return false;
  return failureCount < MAX_QUERY_RETRIES;
}
