/**
 * Failure types from the Gemini path that another module has to BRANCH on.
 *
 * Separate from `gemini.ts` for one measured reason: that module constructs the
 * SDK client at import time, and ten route test files mock it with a factory
 * returning only `analyzeVideo`. `job-runner.ts` reads this class inside its
 * failure classifier, so importing it from there would throw
 * "No GeminiPollTimeoutError export is defined on the mock" the first time a
 * route test drove a job to fail: an instrument error, arriving dressed as a
 * product failure, in a test written about something else entirely. Nothing
 * mocks this module, because there is nothing in it to mock.
 */

/**
 * The poll phase passed `POLL_TIMEOUT_MS` waiting for an uploaded walkthrough
 * to become ACTIVE.
 *
 * A CLASS, not a message, because `job-runner.ts` branches on it: this is the
 * one failure on this path it treats as retryable, and matching on the English
 * sentence would couple the queue's state machine to a string that any
 * log-tidying edit changes with the whole suite still green.
 * `report-pipeline.ts` rethrows the original value, so the type survives that
 * boundary, and the api-server builds as a single esbuild bundle, so there is
 * one realm and `instanceof` holds.
 *
 * It carries no `retryable` flag. This module's job is to say WHAT happened;
 * what to do about it is one policy, and it lives in the runner. When the
 * deferred bounds on the upload and the analysis call land there will be a
 * second condition, and they should not each guess the runner's policy.
 */
export class GeminiPollTimeoutError extends Error {
  constructor() {
    super("Timed out waiting for Gemini file to become ACTIVE");
    this.name = "GeminiPollTimeoutError";
  }
}
