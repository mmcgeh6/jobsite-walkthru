/**
 * Whether a failed query is worth sending again.
 *
 * THE DEFECT THIS FIXES, measured against a running server. Opening a report
 * that no longer exists showed "LOADING REPORT DATA..." for 7.1 SECONDS and
 * sent THREE requests to an endpoint that had already answered 404 on the
 * first. React Query's default is `retry: 3` with exponential backoff, and this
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
 * Read STRUCTURALLY, the way `lib/api-errors.ts` reads its statuses, because
 * `@workspace/api-client-react` does not re-export the error class it throws.
 */
export const MAX_QUERY_RETRIES = 3;

/** 4xx codes that mean "not now" rather than "no". */
const RETRYABLE_CLIENT_ERRORS = new Set([408, 429]);

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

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
 * The retry predicate React Query calls. Signature is theirs: it is handed the
 * number of failures SO FAR, so `failureCount < MAX` allows that many retries
 * after the first attempt.
 */
export function shouldRetryQuery(
  failureCount: number,
  error: unknown,
): boolean {
  if (isSettledClientError(error)) return false;
  return failureCount < MAX_QUERY_RETRIES;
}
