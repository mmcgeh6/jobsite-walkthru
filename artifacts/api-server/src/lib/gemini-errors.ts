/**
 * Failure types from the Gemini path that another module has to BRANCH on.
 *
 * Separate from `gemini.ts` for one measured reason: that module constructs the
 * SDK client at import time, and ten route test files mock it with a factory
 * returning only `analyzeVideo`. `job-runner.ts` reads this class inside its
 * failure classifier, so importing it from there would throw
 * "No GeminiDeadlineError export is defined on the mock" the first time a
 * route test drove a job to fail: an instrument error, arriving dressed as a
 * product failure, in a test written about something else entirely. Nothing
 * mocks this module, because there is nothing in it to mock.
 */

/**
 * Which phase of `analyzeVideo` was running when the budget expired.
 *
 * For the LOG LINE ONLY. `job-runner.ts` deliberately does not branch on it:
 * the policy is identical for all three (requeue, keep the video, spend one
 * attempt), and a discriminator the runner reads is a second condition waiting
 * to drift from the first.
 */
export type GeminiPhase = "upload" | "poll" | "analysis";

/**
 * One budget, `ANALYSIS_TIMEOUT_MS`, covers the upload, the wait for ACTIVE and
 * the analysis call together, so ONE error covers all three.
 *
 * A CLASS, not a message, because `job-runner.ts` branches on it: this is the
 * one failure on this path it treats as retryable, and matching on the English
 * sentence would couple the queue's state machine to a string that any
 * log-tidying edit changes with the whole suite still green.
 * `report-pipeline.ts` rethrows the original value, so the type survives that
 * boundary, and the api-server builds as a single esbuild bundle, so there is
 * one realm and `instanceof` holds.
 *
 * **It was called `GeminiPollTimeoutError` and covered the poll alone.** The
 * rename is the point rather than tidying: under a shared budget the old name
 * and its old message ("waiting for Gemini file to become ACTIVE") were thrown
 * for an upload that never reached the poll, so a reader of the runner's one
 * `instanceof` would have concluded the upload was still unbounded. It is not.
 *
 * It carries no `retryable` flag. This module's job is to say WHAT happened;
 * what to do about it is one policy, and it lives in the runner.
 */
export class GeminiDeadlineError extends Error {
  readonly phase: GeminiPhase;

  constructor(phase: GeminiPhase) {
    super(`Timed out in the ${phase} phase, against one shared Gemini budget`);
    this.name = "GeminiDeadlineError";
    this.phase = phase;
  }
}

/**
 * The status code the provider answers with when the request itself was not
 * valid. On the Files API it is the verdict on the BYTES: the upload arrived
 * and could not be processed as a video.
 *
 * A NUMBER rather than the sentence beside it, and that is the whole reason
 * the runner can act on this at all. The message is the provider's prose and
 * has already changed once inside this product's lifetime; the code is a
 * documented contract. `describeFileRejection` renders both for a human, and
 * nothing branches on what it returns.
 *
 * Measured in production before this was written: 5 jobs, 4 attempts each, 20
 * identical answers of this code for the same bytes. That determinism is what
 * makes it safe to stop after one.
 */
export const PROVIDER_INVALID_ARGUMENT = 3;

/**
 * The provider looked at an uploaded walkthrough and refused it.
 *
 * A CLASS for the same reason `GeminiDeadlineError` is one: `job-runner.ts`
 * has to branch on it, and the alternative is matching the English sentence,
 * which any log-tidying edit changes with the whole suite still green.
 *
 * `code` is optional because the provider may answer FAILED with no status at
 * all. That absence is NOT the invalid-argument case and must not be treated
 * as one: an answer this code cannot read is an answer it does not have, and
 * the retry it would otherwise skip is the PM's walkthrough.
 *
 * It carries no `terminal` flag, matching its sibling: this module says WHAT
 * happened, and `retryable-run-failure.ts` holds the one policy.
 */
export class GeminiFileRejectedError extends Error {
  readonly code: number | undefined;

  constructor(reason: string, code: number | undefined) {
    super(`Gemini file processing failed: ${reason}`);
    this.name = "GeminiFileRejectedError";
    this.code = code;
  }
}
