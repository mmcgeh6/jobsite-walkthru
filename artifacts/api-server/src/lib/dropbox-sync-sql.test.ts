import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  DB_NOW_NAIVE,
  MAX_RETRY_AFTER_MS,
  retryAfterFromDbNow,
} from "./dropbox-sync-sql";

/**
 * The real dialect, not a stub, and it needs no database: `sqlToQuery` is the
 * same call drizzle makes on the way to the driver, so what it returns is the
 * statement text Postgres would actually receive and the parameters it would
 * receive them as. That distinction is the entire point of this file. A test
 * that asserted on the fragment's internal chunks would pass for an expression
 * that never reaches the database in the shape it looks like it has.
 */
const dialect = new PgDialect();
const render = (fragment: ReturnType<typeof retryAfterFromDbNow>) =>
  dialect.sqlToQuery(fragment);

describe("retryAfterFromDbNow", () => {
  it("anchors the wait on the database clock and never on this process", () => {
    const { sql: text } = render(retryAfterFromDbNow(60_000));

    // The guarantee, stated as the two halves it is made of. `now()` is what
    // makes the anchor the moment of the WRITE rather than the moment the pass
    // began, and the cast is what keeps that value an instant rather than a
    // wall clock reading in whatever timezone the session happens to carry.
    expect(text).toContain("now()");
    expect(text).toContain("AT TIME ZONE 'UTC'");
    expect(text).toContain("make_interval");
  });

  it("sends the wait as a duration, so no instant is computed here", () => {
    const { sql: text, params } = render(retryAfterFromDbNow(90_000));

    // 90 seconds, as a number. If this is ever a Date again, the value was
    // computed from this process's clock before it was sent, which is the
    // defect: the arithmetic would happen at the top of a pass and the row
    // would be written minutes later.
    expect(params).toEqual([90]);
    expect(params.every((p) => typeof p === "number")).toBe(true);

    // Belt-and-braces against the same thing said the other way round: nothing
    // resembling a serialised timestamp appears anywhere in the statement.
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("carries sub-second waits without rounding them away", () => {
    // Not a hypothetical: a 429's Retry-After arrives in milliseconds from the
    // client and is clamped, not rounded, so a 1500ms instruction must not
    // become one second or two.
    const { params } = render(retryAfterFromDbNow(1_500));
    expect(params).toEqual([1.5]);
  });

  it("renders zero as an immediate retry rather than refusing it", () => {
    // Zero is a legitimate instruction ("try again on the next pass") and is
    // the boundary of the negative guard below. It must not be swept into it.
    const { params } = render(retryAfterFromDbNow(0));
    expect(params).toEqual([0]);
  });

  it("refuses a negative wait, because that is a retry time in the past", () => {
    // The whole defect this module removes, arriving through the front door.
    expect(() => retryAfterFromDbNow(-1)).toThrow(RangeError);
    expect(() => retryAfterFromDbNow(-60_000)).toThrow(/negative/);
  });

  it("refuses NaN and Infinity instead of handing Postgres an interval it cannot build", () => {
    // This runs inside a catch block in the runner. A throw from the driver
    // there escapes the whole pass, so the poller logs a crashed tick while the
    // lease parks the row for five minutes. Throwing HERE is loud in the same
    // place the fault came from and costs one report, not the pass.
    expect(() => retryAfterFromDbNow(Number.NaN)).toThrow(TypeError);
    expect(() => retryAfterFromDbNow(Number.POSITIVE_INFINITY)).toThrow(
      TypeError,
    );
    expect(() => retryAfterFromDbNow(Number.NEGATIVE_INFINITY)).toThrow(
      TypeError,
    );
  });

  it("refuses a wait beyond the sanity bound", () => {
    expect(() => retryAfterFromDbNow(MAX_RETRY_AFTER_MS + 1)).toThrow(
      RangeError,
    );
    // And accepts the bound itself, so the guard is a ceiling rather than an
    // off-by-one that rejects the largest legal value.
    expect(() => retryAfterFromDbNow(MAX_RETRY_AFTER_MS)).not.toThrow();
  });

  it("keeps the sanity bound far above every wait this system asks for", () => {
    // A bound below the real curve would dead-letter healthy reports during an
    // outage. Thirty minutes is the documented ceiling on the backoff.
    expect(MAX_RETRY_AFTER_MS).toBeGreaterThan(30 * 60_000);
  });
});

describe("DB_NOW_NAIVE", () => {
  it("is the UTC-cast database clock, not a bare now()", () => {
    // A bare now() is timestamptz, and assigning one to this schema's naive
    // timestamp columns converts it through the session timezone. The whole
    // family of timezone defects in this area starts with that one omission.
    const { sql: text, params } = dialect.sqlToQuery(DB_NOW_NAIVE);
    expect(text).toBe("(now() AT TIME ZONE 'UTC')");
    expect(params).toEqual([]);
  });
});
