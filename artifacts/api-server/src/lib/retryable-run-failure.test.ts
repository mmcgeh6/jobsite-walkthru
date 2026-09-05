import { describe, expect, it } from "vitest";
import {
  GeminiDeadlineError,
  GeminiFileRejectedError,
  PROVIDER_INVALID_ARGUMENT,
} from "./gemini-errors";
import {
  isRetryableRunFailure,
  isTerminalRunFailure,
  RESOURCE_BOUND_SQLSTATES_FOR_TESTS,
  MAX_CAUSE_DEPTH_FOR_TESTS,
} from "./retryable-run-failure";

/**
 * Shaped like what actually arrives, not like what is convenient to build.
 *
 * `pg` raises a `DatabaseError` carrying `code`; drizzle catches it and throws
 * its own error with the driver's on `cause`. Everything below drives that
 * two-level shape, because the one-level shape is the one a naive
 * implementation passes and production never produces.
 */
function driverError(code: string): Error & { code: string } {
  const err = new Error(`db said ${code}`) as Error & { code: string };
  err.code = code;
  return err;
}

function wrappedByDrizzle(code: string): Error {
  return new Error("Failed query: select 1", { cause: driverError(code) });
}

describe("isRetryableRunFailure", () => {
  it("recognises the Gemini deadline, which is the case that already shipped", () => {
    expect(isRetryableRunFailure(new GeminiDeadlineError("analysis"))).toBe(
      true,
    );
  });

  it("recognises a statement the database aborted THROUGH drizzle's wrapper", () => {
    const wrapped = wrappedByDrizzle("57014");
    // The property the naive implementation reads. If this ever stops being
    // undefined the wrapper has changed shape and the walk below is measuring
    // something else.
    expect((wrapped as { code?: unknown }).code).toBeUndefined();
    expect(isRetryableRunFailure(wrapped)).toBe(true);
  });

  it("recognises it under a wrapper that carries a code of its own", () => {
    // The third call site of the shared walk, pinned here for the same reason
    // as at the other two: the property lives in the walk and the edit happens
    // in the caller. A walk that stopped at the first coded link would find
    // ECONNRESET, reject it, and call a bounded statement terminal, which on
    // this path deletes a walkthrough that cannot be re-filmed.
    const wrapped = Object.assign(
      new Error("Failed query: select 1", { cause: driverError("57014") }),
      { code: "ECONNRESET" },
    );
    expect(isRetryableRunFailure(wrapped)).toBe(true);
  });

  it("recognises every code it claims to, so the set cannot grow untested", () => {
    for (const code of RESOURCE_BOUND_SQLSTATES_FOR_TESTS) {
      expect(isRetryableRunFailure(wrappedByDrizzle(code)), code).toBe(true);
      expect(isRetryableRunFailure(driverError(code)), code).toBe(true);
    }
    // Pinned, so adding a code to the product without deciding it here fails
    // rather than riding in on the loop above.
    // The set is deliberately ONE code. Every neighbouring bound considered
    // for this pool fails with an error carrying no code at all, which is why
    // none of them ship; the pool's own comment records that reasoning.
    expect([...RESOURCE_BOUND_SQLSTATES_FOR_TESTS].sort()).toEqual(["57014"]);
  });

  /**
   * THE CONTROLS. Each is a real failure of this product, and each must stay
   * terminal: retrying reproduces it exactly, and treating it as retryable
   * would keep a walkthrough on the disk for every genuinely broken report.
   */
  it.each([
    ["a foreign key refusing a write", wrappedByDrizzle("23503")],
    ["a delete refused by a restrict rule", wrappedByDrizzle("23001")],
    ["a not-null column rejecting a finding", wrappedByDrizzle("23502")],
    [
      "a missing video file",
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    ],
    ["an ordinary failure with no code at all", new Error("boom")],
  ])("leaves %s terminal", (_label, err) => {
    expect(isRetryableRunFailure(err)).toBe(false);
  });

  /**
   * A getter that throws must not escape, because this runs inside the
   * runner's catch block: an exception here leaves the job row stuck as
   * `running` with no outcome recorded, which is worse than the failure being
   * classified.
   */
  it("survives an error whose properties throw when read", () => {
    const hostile = {};
    Object.defineProperty(hostile, "code", {
      get() {
        throw new Error("nope");
      },
    });
    Object.defineProperty(hostile, "cause", {
      get() {
        throw new Error("nope");
      },
    });
    expect(() => isRetryableRunFailure(hostile)).not.toThrow();
    expect(isRetryableRunFailure(hostile)).toBe(false);
  });

  it("is not fooled by a value that merely looks like an error", () => {
    expect(isRetryableRunFailure(null)).toBe(false);
    expect(isRetryableRunFailure(undefined)).toBe(false);
    expect(isRetryableRunFailure("57014")).toBe(false);
    expect(isRetryableRunFailure({ code: 57014 })).toBe(false);
  });

  it("terminates on a cause chain that points at itself", () => {
    const looping = new Error("round and round") as Error & { cause?: unknown };
    looping.cause = looping;
    // The assertion is that this returns at all. A classifier that loops for
    // ever inside a failure handler is worse than the failure it is reading.
    expect(isRetryableRunFailure(looping)).toBe(false);
  });

  /**
   * THE DEPTH MARGIN, which is the only property here worth pinning.
   *
   * An earlier version of these tests drove the loop off the constant itself,
   * so both moved together and neither could fail: changing the cap from 4 to
   * 2 or to 8 left them green. Driving them off a LITERAL is no better, since
   * it only restates the constant. What actually matters is the margin over
   * the depth the product really produces, which is one: the query builder
   * wraps the driver error exactly once. A cap at or below that depth stops
   * finding the SQLSTATE, and an unrecognised bound deletes the walkthrough.
   *
   * So this asserts the margin rather than the number, and the case at the
   * product's real depth is covered by the wrapper test at the top of this
   * file. A cap of 2 or 8 is correct and passes; a cap of 1 or 0 is not and
   * fails.
   */
  it("walks deeper than the one level the query builder produces", () => {
    const DRIZZLE_WRAP_DEPTH = 1;
    expect(MAX_CAUSE_DEPTH_FOR_TESTS).toBeGreaterThan(DRIZZLE_WRAP_DEPTH);
    // And exercised at the product's real shape rather than one level past it.
    // Driving a deeper chain here looked stronger and was wrong: it failed a
    // cap of 2, which is a perfectly correct cap for a builder that wraps
    // once. A test that rejects a correct configuration is a test that will be
    // deleted.
    let wrapped: Error = driverError("57014");
    for (let i = 0; i < DRIZZLE_WRAP_DEPTH; i += 1) {
      wrapped = new Error("wrap", { cause: wrapped });
    }
    expect(isRetryableRunFailure(wrapped)).toBe(true);
  });

  /**
   * The walk stops somewhere, and that it stops at all is the point rather
   * than where. A chain longer than any cap this module would plausibly carry
   * must not be walked for ever inside a failure handler.
   */
  it("stops walking an unbounded chain", () => {
    let deep: Error = driverError("57014");
    for (let i = 0; i < 100; i += 1) deep = new Error("wrap", { cause: deep });
    expect(isRetryableRunFailure(deep)).toBe(false);
  });
});

describe("isTerminalRunFailure", () => {
  /**
   * THE VALUE, pinned once and on its own. Everything else in this block
   * drives the constant, which is right for the mechanism and blind to the
   * constant being wrong: change it to 4 and every other assertion here and in
   * the runner stays green while a real status 3 gets its retries back.
   *
   * 3 is `INVALID_ARGUMENT` in Google's canonical status codes, and it is what
   * production answered on every one of the twenty attempts measured before
   * this shipped.
   */
  it("is the provider's invalid-argument code, and not a code we chose", () => {
    expect(PROVIDER_INVALID_ARGUMENT).toBe(3);
  });

  it("recognises the one verdict a second attempt cannot change", () => {
    expect(
      isTerminalRunFailure(
        new GeminiFileRejectedError(
          "status 3, The file failed to be processed.",
          PROVIDER_INVALID_ARGUMENT,
        ),
      ),
    ).toBe(true);
  });

  /**
   * THE CONTROLS ARE THE TEST. Everything here is a refusal too, and every one
   * of them keeps its retries: a provider having a bad minute, a provider that
   * sent a status this code cannot read, and a status that is merely close to
   * the one that matters. Widening the predicate to "is a rejection" passes the
   * case above and fails every row below, which is the whole point of writing
   * them out.
   */
  it.each([
    ["INTERNAL, which is the provider and not the file", 13],
    ["UNAVAILABLE, which is the provider being busy", 14],
    ["a code one below the one that counts", PROVIDER_INVALID_ARGUMENT - 1],
    ["a code one above it", PROVIDER_INVALID_ARGUMENT + 1],
    ["no code at all", undefined],
  ])("keeps the retry budget for %s", (_label, code) => {
    expect(isTerminalRunFailure(new GeminiFileRejectedError("why", code))).toBe(
      false,
    );
  });

  it("does not fire for the failures the runner already knew about", () => {
    expect(isTerminalRunFailure(new GeminiDeadlineError("poll"))).toBe(false);
    expect(isTerminalRunFailure(wrappedByDrizzle("57014"))).toBe(false);
    expect(isTerminalRunFailure(new Error("Empty response from Gemini"))).toBe(
      false,
    );
    expect(isTerminalRunFailure(undefined)).toBe(false);
  });

  /**
   * A plain error carrying the same fields is not the same fact. The class is
   * what the runner branches on, and a duck-typed match would let any error
   * that happened to grow a numeric `code` of 3 take a walkthrough's retries
   * away. `pg` raises errors with a `code` on them, which is exactly that
   * shape one field short.
   */
  it("is not fooled by a plain error wearing the same shape", () => {
    const impostor = new Error(
      "Gemini file processing failed: status 3",
    ) as Error & { code: number };
    impostor.code = PROVIDER_INVALID_ARGUMENT;
    expect(isTerminalRunFailure(impostor)).toBe(false);
  });

  /**
   * The two predicates answer different questions and both may say no. This
   * pins that they are not each other's negation, which is the reading a
   * future edit is most likely to take when it tries to merge them.
   */
  it("is not the negation of isRetryableRunFailure", () => {
    const unnamed = new Error("Empty response from Gemini");
    expect(isRetryableRunFailure(unnamed)).toBe(false);
    expect(isTerminalRunFailure(unnamed)).toBe(false);
  });
});
