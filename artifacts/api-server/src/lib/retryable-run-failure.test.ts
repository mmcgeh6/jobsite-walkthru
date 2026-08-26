import { describe, expect, it } from "vitest";
import { GeminiDeadlineError } from "./gemini-errors";
import {
  isRetryableRunFailure,
  RESOURCE_BOUND_SQLSTATES_FOR_TESTS,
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

  it("recognises a session closed for sitting idle inside a transaction", () => {
    expect(isRetryableRunFailure(wrappedByDrizzle("25P03"))).toBe(true);
  });

  it("recognises every code it claims to, so the set cannot grow untested", () => {
    for (const code of RESOURCE_BOUND_SQLSTATES_FOR_TESTS) {
      expect(isRetryableRunFailure(wrappedByDrizzle(code)), code).toBe(true);
      expect(isRetryableRunFailure(driverError(code)), code).toBe(true);
    }
    // Pinned, so adding a code to the product without deciding it here fails
    // rather than riding in on the loop above.
    expect([...RESOURCE_BOUND_SQLSTATES_FOR_TESTS].sort()).toEqual([
      "25P03",
      "57014",
    ]);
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

  it("gives up rather than walking an unbounded chain", () => {
    // Deeper than the product ever produces, so this pins the bound rather
    // than the behaviour: drizzle wraps once.
    let deep: Error = driverError("57014");
    for (let i = 0; i < 10; i += 1) deep = new Error("wrap", { cause: deep });
    expect(isRetryableRunFailure(deep)).toBe(false);
  });
});
