import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  DB_NOW_EPOCH_MS,
  DB_NOW_NAIVE,
  epochMs,
  MAX_RETRY_AFTER_MS,
  retryAfterFromDbNow,
  assertRecoveryBounds,
} from "./dropbox-sync-sql";

/**
 * The real dialect, not a stub, and it needs no database: `sqlToQuery` is the
 * same call drizzle makes on the way to the driver, so what it returns is the
 * statement text Postgres would actually receive and the parameters it would
 * receive them as.
 *
 * EVERY ASSERTION HERE PINS THE WHOLE STATEMENT, not a substring of it, and
 * that was a correction. The first version of this file checked that the text
 * contained "now()", "AT TIME ZONE 'UTC'" and "make_interval", which sounds
 * thorough and is not: a review proved by mutation that `secs =>` could become
 * `mins =>` (a sixty times longer wait) and `+` could become `-` (a retry time
 * in the past, instantly re-claimable, which is the exact defect this module
 * removes) with all nine tests still green. `toContain` cannot see an operator
 * and cannot see a unit. These fragments have one correct spelling each, so
 * pinning the whole string costs nothing and catches every rewrite of it.
 */
const dialect = new PgDialect();
const render = (fragment: ReturnType<typeof retryAfterFromDbNow>) =>
  dialect.sqlToQuery(fragment);

describe("retryAfterFromDbNow", () => {
  it("renders exactly one anchored addition, operator and unit included", () => {
    const { sql: text, params } = render(retryAfterFromDbNow(60_000));

    expect(text).toBe("(now() AT TIME ZONE 'UTC') + make_interval(secs => $1)");
    expect(params).toEqual([60]);
  });

  it("sends the wait as a bound duration, so no instant is computed here", () => {
    const { sql: text, params } = render(retryAfterFromDbNow(90_000));

    // 90 seconds, as a bound parameter. If this is ever a Date again, the value
    // was computed from this process's clock before it was sent, which is the
    // defect: the arithmetic would happen at the top of a pass and the row
    // would be written minutes later. A number here also means the value is
    // parameterised rather than inlined into the statement text.
    expect(params).toEqual([90]);
    expect(params.every((p) => typeof p === "number")).toBe(true);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(text).not.toContain("90");
  });

  it("carries sub-second waits without rounding them away", () => {
    // Not a hypothetical: a 429's Retry-After arrives in milliseconds from the
    // client and is clamped, not rounded, so a 1500ms instruction must not
    // become one second or two.
    const { params } = render(retryAfterFromDbNow(1_500));
    expect(params).toEqual([1.5]);
  });

  it("renders zero as an immediate retry rather than refusing it", () => {
    // Zero is a legitimate instruction and the boundary of the negative guard
    // below, so it must not be swept into it. Whether zero is SAFE depends on
    // the sweeper's tick, which this module does not know; the floor that keeps
    // a retry off the very next pass lives in the runner.
    const { params } = render(retryAfterFromDbNow(0));
    expect(params).toEqual([0]);
  });

  it("refuses a negative wait, because that is a retry time in the past", () => {
    // The whole defect this module removes, arriving through the front door.
    expect(() => retryAfterFromDbNow(-1)).toThrow(RangeError);
    expect(() => retryAfterFromDbNow(-60_000)).toThrow(/negative/);
  });

  it("refuses NaN and Infinity instead of handing Postgres an interval it cannot build", () => {
    // This runs inside a catch block in the runner. Refusing here keeps the
    // fault attached to the value that caused it rather than to whatever the
    // driver would have done with it.
    expect(() => retryAfterFromDbNow(Number.NaN)).toThrow(TypeError);
    expect(() => retryAfterFromDbNow(Number.POSITIVE_INFINITY)).toThrow(
      TypeError,
    );
    expect(() => retryAfterFromDbNow(Number.NEGATIVE_INFINITY)).toThrow(
      TypeError,
    );
  });

  /**
   * The bound's real job, which is NOT reachable from either caller today. Both
   * clamp first. It exists because the parameter is a `number` and so is an
   * epoch-milliseconds instant, so the type system cannot tell a duration from
   * the very mistake this module was written to remove.
   */
  it("refuses a duration that is really an epoch-milliseconds instant", () => {
    const anInstant = Date.UTC(2026, 7, 13, 3, 21, 35);
    expect(anInstant).toBeGreaterThan(MAX_RETRY_AFTER_MS);
    expect(() => retryAfterFromDbNow(anInstant)).toThrow(RangeError);

    expect(() => retryAfterFromDbNow(MAX_RETRY_AFTER_MS + 1)).toThrow(
      RangeError,
    );
    // And it accepts the bound itself, so the guard is a ceiling rather than an
    // off-by-one that rejects the largest legal value.
    expect(() => retryAfterFromDbNow(MAX_RETRY_AFTER_MS)).not.toThrow();
  });

  it("keeps the sanity bound far above every wait this system asks for", () => {
    // A bound below the real curve would dead-letter healthy reports during an
    // outage. Thirty minutes is the documented ceiling on the backoff.
    expect(MAX_RETRY_AFTER_MS).toBeGreaterThan(30 * 60_000);
  });
});

describe("the database clock expressions", () => {
  it("DB_NOW_NAIVE is the UTC-cast clock, not a bare now()", () => {
    // A bare now() is timestamptz, and assigning one to this schema's naive
    // timestamp columns converts it through the session timezone. The whole
    // family of timezone defects in this area starts with that one omission.
    const { sql: text, params } = dialect.sqlToQuery(DB_NOW_NAIVE);
    expect(text).toBe("(now() AT TIME ZONE 'UTC')");
    expect(params).toEqual([]);
  });

  it("DB_NOW_EPOCH_MS sends a number, in milliseconds", () => {
    const { sql: text, params } = dialect.sqlToQuery(DB_NOW_EPOCH_MS);
    expect(text).toBe("(EXTRACT(EPOCH FROM now()) * 1000)");
    expect(params).toEqual([]);
  });

  it("epochMs casts the column to UTC INSIDE the extraction", () => {
    // The cast is the load-bearing part and it has to be inside: EXTRACT on a
    // naive timestamp reads it in the session timezone, so a version that
    // extracted first and cast after would read a wall clock in Houston as an
    // instant and invert every comparison the sweeper makes.
    const { sql: text, params } = dialect.sqlToQuery(
      epochMs(sql.raw("s.behind_since")),
    );
    expect(text).toBe(
      "(EXTRACT(EPOCH FROM (s.behind_since AT TIME ZONE 'UTC')) * 1000)",
    );
    expect(params).toEqual([]);
  });
});

describe("assertRecoveryBounds", () => {
  it("accepts the values the sweeper actually passes", () => {
    expect(() => assertRecoveryBounds(300, 100)).not.toThrow();
  });

  it("refuses a lease that would make the statement admit a LIVE lease", () => {
    // Zero or negative is the dangerous direction: the comparison becomes
    // `retry_after > now()`, which every future value satisfies, including a
    // lease held by a worker that is uploading right now.
    for (const bad of [0, -1, -300]) {
      expect(() => assertRecoveryBounds(bad, 100)).toThrow(RangeError);
    }
  });

  it("refuses a fractional or non-finite lease", () => {
    for (const bad of [0.5, 299.999, NaN, Infinity]) {
      expect(() => assertRecoveryBounds(bad, 100)).toThrow(RangeError);
    }
  });

  it("refuses a limit that would update nothing or everything", () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => assertRecoveryBounds(300, bad)).toThrow(RangeError);
    }
  });

  it("names the offending value, so the log says which one was wrong", () => {
    // Two arguments of the same type is exactly the shape where a generic
    // message sends someone to the wrong one.
    expect(() => assertRecoveryBounds(-7, 100)).toThrow(
      /lease seconds, got -7/,
    );
    expect(() => assertRecoveryBounds(300, -7)).toThrow(/row limit, got -7/);
  });
});
