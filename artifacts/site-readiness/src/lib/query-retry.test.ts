import { describe, it, expect } from "vitest";
import {
  shouldRetryQuery,
  isRetryingAfterFailure,
  isSettledClientError,
  MAX_QUERY_RETRIES,
} from "./query-retry";
import { queryClient } from "../App";

/**
 * WHY THE POLICY IS TESTED HERE AND NOT THROUGH A COMPONENT.
 *
 * `src/test/utils.tsx` builds its own QueryClient with `retry: false`, on
 * purpose: component tests should not sit through backoff. That also means no
 * component test can observe the app's real retry default, so a "does not retry
 * a 404" test written against `renderWithClient` would pass with this file
 * deleted. It would be asserting the harness.
 *
 * So the predicate is a plain function tested directly, and the last block
 * checks that the app is actually wired to it. Both halves are needed: the
 * function can be correct and unused.
 */
describe("which failures are worth sending again", () => {
  it("does not retry a status the server has already decided", () => {
    // The measured defect: a dead report link retried a 404 three times and
    // showed a loading bar for 7.1 seconds before saying anything.
    for (const status of [400, 401, 403, 404, 409, 410, 422]) {
      expect(shouldRetryQuery(0, { status })).toBe(false);
    }
  });

  it("still retries the two 4xx codes that mean 'not now'", () => {
    // Leaving these out is the easy mistake: they are the server asking for a
    // pause, not refusing. Neither is issued by this API today.
    expect(shouldRetryQuery(0, { status: 408 })).toBe(true);
    expect(shouldRetryQuery(0, { status: 429 })).toBe(true);
  });

  it("retries a server error and a transport failure", () => {
    // A jobsite LTE drop has no status at all, and is the case retrying exists
    // for. Asserting it explicitly, because a predicate that returned false for
    // everything would satisfy the 404 test above on its own.
    expect(shouldRetryQuery(0, { status: 500 })).toBe(true);
    expect(shouldRetryQuery(0, { status: 503 })).toBe(true);
    expect(shouldRetryQuery(0, new TypeError("Failed to fetch"))).toBe(true);
    expect(shouldRetryQuery(0, undefined)).toBe(true);
    expect(shouldRetryQuery(0, "a string, somehow")).toBe(true);
  });

  it("caps retries at a number a person on a job site will wait out", () => {
    // Pinned as a LITERAL, deliberately, and not as the symbol. Every other
    // assertion here is written in terms of MAX_QUERY_RETRIES, so raising it
    // from 3 to 10 keeps all of them green while a dropped LTE connection backs
    // off through ten attempts. React Query's backoff is 2**n seconds, so this
    // constant is the difference between roughly 7 seconds and roughly 17
    // minutes. Changing it should be an edit to this line.
    expect(MAX_QUERY_RETRIES).toBe(3);
  });

  it("gives up after the cap, so a retryable failure cannot loop for ever", () => {
    expect(shouldRetryQuery(MAX_QUERY_RETRIES - 1, { status: 500 })).toBe(true);
    expect(shouldRetryQuery(MAX_QUERY_RETRIES, { status: 500 })).toBe(false);
    expect(shouldRetryQuery(MAX_QUERY_RETRIES + 1, { status: 500 })).toBe(
      false,
    );
  });

  it("reads a status structurally, and is not fooled by a lookalike", () => {
    // The generated client does not re-export its error class, so this reads
    // `.status` off whatever it is handed. A string status is not a status.
    expect(isSettledClientError({ status: 404 })).toBe(true);
    expect(isSettledClientError({ status: "404" })).toBe(false);
    expect(isSettledClientError({})).toBe(false);
    expect(isSettledClientError(null)).toBe(false);
  });
});

describe("the app runs the policy this file describes", () => {
  /**
   * The half that makes the rest mean anything. Everything above passes with
   * `defaultOptions` deleted from App.tsx, in which case React Query's own
   * `retry: 3` comes back and the 7.1 seconds returns with it.
   */
  it("wires the predicate into the query client it ships", () => {
    expect(queryClient.getDefaultOptions().queries?.retry).toBe(
      shouldRetryQuery,
    );
  });
});

describe("isRetryingAfterFailure", () => {
  it("is true while a query that already failed tries again with nothing to show", () => {
    expect(
      isRetryingAfterFailure({ isPending: true, errorUpdateCount: 1 }),
    ).toBe(true);
  });

  it("is false on a first load that has never failed", () => {
    // Otherwise every screen would open showing its failure panel.
    expect(
      isRetryingAfterFailure({ isPending: true, errorUpdateCount: 0 }),
    ).toBe(false);
  });

  it("is false once there is something to show again", () => {
    // errorUpdateCount never goes back down, so reading it alone would leave a
    // recovered screen stuck on its error panel for ever.
    expect(
      isRetryingAfterFailure({ isPending: false, errorUpdateCount: 3 }),
    ).toBe(false);
  });
});

describe("shouldRetryQuery and a deadline", () => {
  it("does not send a request again that we already stopped waiting for", () => {
    // A deadline has already waited out the transport's own retries, so
    // repeating it buys no information and multiplies the wait by the retry
    // count. Read by name rather than instanceof, so a second copy of the
    // client module cannot make this quietly answer the wrong thing.
    const timedOut = { name: "RequestTimeoutError" };
    expect(shouldRetryQuery(0, timedOut)).toBe(false);
  });

  it("still retries an ordinary transport failure", () => {
    // The pair that makes the assertion above mean something: without it,
    // "returns false" would also pass against a policy that never retries.
    expect(shouldRetryQuery(0, new TypeError("Failed to fetch"))).toBe(true);
  });
});
