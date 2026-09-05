import {
  GeminiDeadlineError,
  GeminiFileRejectedError,
  PROVIDER_INVALID_ARGUMENT,
} from "./gemini-errors";
import { driverError, MAX_CAUSE_DEPTH_FOR_TESTS } from "./pg-error";

/**
 * The SQLSTATE Postgres raises when it enforces the pool's statement bound.
 *
 * `57014` is `query_canceled`. Nothing in this product cancels a query and no
 * route exposes one, so in practice it means this bound. It is deliberately
 * not stated as a guarantee: an operator's `pg_cancel_backend`, a managed
 * platform's maintenance tooling, or a pooler in front of Postgres can raise
 * it too. That costs nothing, because the answer for every one of those is the
 * answer this module already gives, which is to retry rather than to destroy
 * the upload.
 *
 * A SET rather than a comparison because this is the kind of list that grows,
 * and it is held as a CODE rather than a message: the wording is a third
 * party's and changes between server versions, while the SQLSTATE is a
 * documented contract. That distinction is load-bearing rather than stylistic.
 *
 * THIS PARAGRAPH USED TO CONCLUDE THAT THE POOL BOUNDS ONLY THE STATEMENT, on
 * the reasoning that the neighbouring bounds fail with a bare `Error` carrying
 * no code and that a failure this module cannot recognise is terminal. Both
 * halves have since moved. The runner requeues ANY failure under the attempt
 * cap, named or not, and the pool now carries a keepalive as well, whose
 * failure this module deliberately does NOT name: a socket death is a system
 * error code rather than a SQLSTATE, and this set is built from SQLSTATEs.
 * What that costs is one thing and it is real: at the attempt cap `keepVideo`
 * is false for it, so a persistent socket fault discards the walkthrough like
 * any other unnamed failure. The pool's own comment carries the rest.
 */
const RESOURCE_BOUND_SQLSTATES = new Set(["57014"]);

/**
 * Was this run cut short by a bound rather than by its work?
 *
 * ONE PREDICATE FOR ALL OF THEM, deliberately, and this is the same argument
 * `gemini-errors.ts` makes about not branching on its phase. The right answer
 * is identical whichever bound fired: requeue, keep the video, spend one
 * attempt. A second condition that told them apart would be a second policy,
 * and a second policy is one that can drift from the first while both look
 * correct in isolation.
 *
 * What it must NOT match is the failure this product is actually made of: a
 * malformed finding, a missing file, a constraint refusing a write. Those are
 * statements about the data and retrying reproduces them exactly, so they stay
 * terminal. The test file carries a control for each.
 */
export function isRetryableRunFailure(err: unknown): boolean {
  if (err instanceof GeminiDeadlineError) return true;

  return (
    driverError(err, (code) => RESOURCE_BOUND_SQLSTATES.has(code)) !== null
  );
}

/**
 * Is this a verdict that another attempt cannot change?
 *
 * THE OPPOSITE QUESTION TO THE ONE ABOVE, and it is not its negation. The
 * runner retries anything it does not recognise, deliberately, because the two
 * failures it cannot tell apart are a broken report and a blip and the cheap
 * way to be wrong is to try again. This predicate is the narrow carve-out from
 * that default, and it has to stay narrow: everything it matches loses its
 * retries.
 *
 * It matches ONE thing. The provider looked at the uploaded bytes and answered
 * with the code that means the argument was invalid, which is a statement
 * about the file rather than about the provider's health. Re-uploading the
 * same bytes gets the same answer, which is not an argument from first
 * principles: it was measured in production over 5 jobs and 20 attempts before
 * this existed, all 20 identical.
 *
 * What it deliberately does NOT match, because each of these CAN come good on
 * a second attempt: a FAILED carrying `INTERNAL` or `UNAVAILABLE`, a FAILED
 * carrying no code at all, the deadline, and every unnamed failure. The cost
 * of matching one of those wrongly is the whole reason for the caution: the
 * PM re-films a jobsite walkthrough, which the retry budget exists to avoid.
 */
export function isTerminalRunFailure(err: unknown): boolean {
  return (
    err instanceof GeminiFileRejectedError &&
    err.code === PROVIDER_INVALID_ARGUMENT
  );
}

/**
 * Exported for the tests alone, so a check can name the codes it is driving
 * without restating them. A test that restates a constant passes when the
 * constant is wrong.
 */
export const RESOURCE_BOUND_SQLSTATES_FOR_TESTS: ReadonlySet<string> =
  RESOURCE_BOUND_SQLSTATES;

/**
 * Re-exported so this module's existing boundary tests keep naming the cap
 * through the module they test. The walk itself, and the cap, now live in
 * `pg-error.ts`: three call sites read the same drizzle wrapping for three
 * different questions, and as three private loops they had already drifted into
 * two depth caps, one getter guard and one cycle guard between them.
 */
export { MAX_CAUSE_DEPTH_FOR_TESTS };
