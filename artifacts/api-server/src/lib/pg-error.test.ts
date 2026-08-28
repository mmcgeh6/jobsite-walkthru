import { describe, it, expect } from "vitest";
import {
  driverError,
  CHECK_VIOLATION,
  MAX_CAUSE_DEPTH_FOR_TESTS,
} from "./pg-error";

/**
 * The walk that finds the driver's error under drizzle's wrapper.
 *
 * Three call sites read it for three different questions, and each of their
 * null paths is a real cost: the delete route answers 500 instead of 409, the
 * job runner rethrows into the catch that leaves a `running` row and disarms
 * both disk reclaimers, and the run classifier calls a bounded statement
 * terminal and deletes a walkthrough that cannot be re-filmed. None of those
 * looks like a bug in the walk when it happens.
 *
 * Nothing here needs a database.
 */

/** What a `pg` DatabaseError looks like to a reader of this module. */
const pgError = (code: string, constraint?: string) =>
  Object.assign(new Error(`refused: ${code}`), { code, constraint });

/** What drizzle throws: a plain Error with the driver's on `.cause`. */
const wrapped = (cause: unknown, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error("Failed query: update ..."), { cause, ...extra });

describe("driverError", () => {
  it("finds a code the caller accepts one link down, under drizzle's wrapper", () => {
    const err = wrapped(pgError(CHECK_VIOLATION, "report_jobs_x"));
    expect(driverError(err, (c) => c === CHECK_VIOLATION)).toEqual({
      code: CHECK_VIOLATION,
      constraint: "report_jobs_x",
    });
  });

  it("WALKS PAST a link whose code the caller does not accept", () => {
    // The regression this file exists for. An earlier version stopped at the
    // first link carrying any string `code` and left the caller to judge it, so
    // a wrapper with its own code hid the driver error underneath. Inert
    // against drizzle 0.45.2, whose wrapper carries no code, and inert
    // silently, which is the reason it is pinned rather than left to the
    // version: the symptom would be every refusal in the product answering 500
    // again, which this repository has already shipped once.
    const err = wrapped(pgError("23503", "reports_project_id_fk"), {
      code: "ECONNRESET",
    });
    expect(driverError(err, (c) => c === "23503")).toEqual({
      code: "23503",
      constraint: "reports_project_id_fk",
    });
  });

  it("REQUIRES the caller to say what it accepts", () => {
    // Not a restatement of the type. A parameter with a default reports arity 1
    // and one without reports 2, so this fails the moment somebody hands the
    // argument a default to quiet a call site, which is the edit that would
    // otherwise turn forgetting it into a call that silently matches nothing
    // for ever. In the job runner that null means `throw err`, and the finalize
    // catch it lands in leaves the row `running`.
    expect(driverError.length).toBe(2);
  });

  it("returns a null constraint rather than failing when the field is absent", () => {
    const err = wrapped(pgError("57014"));
    expect(driverError(err, (c) => c === "57014")).toEqual({
      code: "57014",
      constraint: null,
    });
  });

  it("finds a code at the last link the cap reaches, and not one deeper", () => {
    // THE MARGIN, both sides, and derived from the exported cap rather than
    // from the literal 4. A test that restates the number passes on the day
    // somebody lowers it, which is the drift that matters.
    const chainOf = (depth: number) => {
      let err: unknown = pgError("57014");
      for (let i = 1; i < depth; i += 1) err = wrapped(err);
      return err;
    };
    const accepts = (c: string) => c === "57014";
    expect(
      driverError(chainOf(MAX_CAUSE_DEPTH_FOR_TESTS), accepts),
    ).not.toBeNull();
    expect(
      driverError(chainOf(MAX_CAUSE_DEPTH_FOR_TESTS + 1), accepts),
    ).toBeNull();
  });

  it("stops on a cycle instead of spinning inside a failure handler", () => {
    const err: { cause?: unknown } = new Error("loop");
    err.cause = err;
    expect(driverError(err, () => true)).toBeNull();
  });

  it("survives a getter that throws, because it runs inside a catch", () => {
    // A throwing getter escaping this walk would escape `writeTerminalState`'s
    // catch too, and leave the job row `running` with nothing recording an
    // outcome: worse than the failure being classified.
    const hostile = {
      get code(): string {
        throw new Error("hostile getter");
      },
      cause: pgError(CHECK_VIOLATION, "report_jobs_x"),
    };
    expect(driverError(hostile, (c) => c === CHECK_VIOLATION)).toEqual({
      code: CHECK_VIOLATION,
      constraint: "report_jobs_x",
    });
  });

  it("answers null for the things that are not errors at all", () => {
    for (const value of [null, undefined, "a string", 7, { cause: null }]) {
      expect(driverError(value, () => true)).toBeNull();
    }
  });
});
