import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { MAX_PERMANENT_SYNC_FAILURES } from "@workspace/db/schema";
import {
  DB_NOW_EPOCH_MS,
  epochMs,
  reportIsBehind,
  describedBySameWriter,
  vouchedText,
  deliveryDescriptionVouched,
  MAX_RETRY_AFTER_MS,
  retryAfterFromDbNow,
  assertRecoveryBounds,
  sweeperMayServe,
  undeliverable,
} from "./dropbox-sync-sql";
import { DB_NOW_NAIVE } from "@workspace/db/schema";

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

describe("the delivery description stamps", () => {
  const s = () => sql.raw("s");

  it("compares a stamp against synced_at, on the caller's alias, both sides", () => {
    const { sql: text, params } = render(
      describedBySameWriter(s(), sql.raw("synced_layout_version_at")),
    );

    // THE WHOLE STRING, for this file's stated reason. Every plausible rewrite
    // is invisible to a substring check and each one is a production incident:
    // `=` for `IS NOT DISTINCT FROM` yields NULL when `synced_at` is null,
    // which reaches the row mapper as a null boolean and takes down the whole
    // candidate batch; `IS DISTINCT FROM` inverts the mechanism so every
    // correctly described row reads as unvouchable and the client's entire
    // delivered archive is re-uploaded every thirty seconds.
    expect(text).toBe(
      "(s.synced_layout_version_at IS NOT DISTINCT FROM s.synced_at)",
    );
    // No bind. This asks about one row against itself; a parameter here would
    // mean somebody compared against a value this process computed, which is
    // the two-build hazard the fence table exists to contain.
    expect(params).toEqual([]);
  });

  it("takes the stamp column from its argument rather than hardcoding one", () => {
    // Both axes are stamped with the same `Date` by `recordSuccess`, so an
    // all-vouched or all-unvouched fixture cannot tell a fragment that reads
    // its argument from one that always reads the layout stamp. This can.
    const { sql: text } = render(
      describedBySameWriter(s(), sql.raw("synced_project_name_at")),
    );

    expect(text).toBe(
      "(s.synced_project_name_at IS NOT DISTINCT FROM s.synced_at)",
    );
  });

  it("nulls a value nothing can vouch for, and returns it otherwise", () => {
    const { sql: text } = render(
      vouchedText(
        s(),
        sql.raw("synced_layout_version"),
        sql.raw("synced_layout_version_at"),
      ),
    );

    expect(text).toBe(
      "(CASE WHEN (s.synced_layout_version_at IS NOT DISTINCT FROM s.synced_at) " +
        "THEN s.synced_layout_version END)",
    );
  });

  it("pairs each value with ITS OWN stamp, not with the other axis's", () => {
    // The mutation this exists for: `vouchedText(s, name, layout_at)`. It
    // compiles, it renders valid SQL, and it makes the name axis trust the
    // layout axis's provenance.
    const { sql: text } = render(
      vouchedText(
        s(),
        sql.raw("synced_project_name"),
        sql.raw("synced_project_name_at"),
      ),
    );

    expect(text).toBe(
      "(CASE WHEN (s.synced_project_name_at IS NOT DISTINCT FROM s.synced_at) " +
        "THEN s.synced_project_name END)",
    );
  });

  it("requires a delivery AND both stamps, as a TOTAL expression", () => {
    const { sql: text, params } = render(deliveryDescriptionVouched(s()));

    // `AND`, never `OR`: either axis being unvouchable makes the whole
    // description untrustworthy, and the runner's settle branch compares them
    // as a set. `OR` would settle a report on the strength of the axis that
    // happened to be stamped.
    expect(text.replace(/\s+/g, " ").trim()).toBe(
      "(s.synced_at IS NOT NULL " +
        "AND (s.synced_layout_version_at IS NOT DISTINCT FROM s.synced_at) " +
        "AND (s.synced_project_name_at IS NOT DISTINCT FROM s.synced_at))",
    );
    expect(params).toEqual([]);
  });

  it("is two-valued in every operand, so it can never render a NULL boolean", () => {
    // The property the row mapper's refusal to accept null depends on. `IS NOT
    // NULL` and `IS NOT DISTINCT FROM` are both total; `stamp IS NOT NULL AND
    // stamp = synced_at` is NOT, and yields NULL for a row with no delivery.
    const { sql: text } = render(deliveryDescriptionVouched(s()));

    expect(text).toContain("IS NOT NULL");
    expect(text).toContain("IS NOT DISTINCT FROM");
    // A bare `=` between two nullable columns is the three-valued form this
    // expression must never acquire.
    expect(text).not.toMatch(/synced_at\s*=/);
    expect(text).not.toMatch(/_at\s*=\s*s\./);
  });

  it("carries the caller's alias on BOTH sides of every comparison", () => {
    // The ON CONFLICT arm renders this against the bare table name. A fragment
    // that hardcoded `s` on the right would be valid SQL comparing two
    // DIFFERENT rows, which is the failure that reports nothing at all.
    const { sql: text } = render(
      deliveryDescriptionVouched(sql.raw("report_dropbox_syncs")),
    );

    expect(text).toContain("report_dropbox_syncs.synced_layout_version_at");
    expect(text).toContain("report_dropbox_syncs.synced_project_name_at");
    expect(text).toContain("report_dropbox_syncs.synced_at");
    expect(text).not.toContain(" s.");
  });
});

describe("reportIsBehind", () => {
  const rendered = () =>
    render(
      reportIsBehind(
        sql.raw("s"),
        sql.raw("r"),
        sql.raw("p"),
        sql.raw("a"),
        "process-constant",
      ),
    );

  it("renders four independent reasons, aliased, with the fence bound", () => {
    const { sql: text, params } = rendered();

    // THE WHOLE STATEMENT, for the reason this file's header gives. Each
    // clause has exactly one correct spelling, and every plausible rewrite of
    // them is invisible to a substring check: OR becoming AND narrows the test
    // to the intersection and starves reports silently, and `IS DISTINCT
    // FROM` becoming `<>` makes every comparison against a null UNKNOWN,
    // which a WHERE clause treats as false. Both of those are a deliverable
    // that stops reaching a general contractor with nothing in the logs,
    // which is the failure mode this module was rewritten to make loud.
    //
    // The fourth clause's own three sub-conditions are each load bearing and
    // pinned here whole: the fence equality (the bound constant against the
    // active row, which is what stops two overlapping builds alternating
    // overwrites), the `IS NOT NULL` scope (without it a legacy null-layout
    // report whose render declines re-uploads every thirty seconds for ever),
    // and the decline settle (without it every declined rebuild re-marks on
    // the next tick).
    expect(text.replace(/\s+/g, " ").trim()).toBe(
      "( coalesce(s.synced_revision, -1) <> r.revision " +
        "OR (CASE WHEN (s.synced_layout_version_at IS NOT DISTINCT FROM s.synced_at) " +
        "THEN s.synced_layout_version END) IS DISTINCT FROM r.pdf_layout_version " +
        "OR (CASE WHEN (s.synced_project_name_at IS NOT DISTINCT FROM s.synced_at) " +
        "THEN s.synced_project_name END) IS DISTINCT FROM p.name " +
        "OR (a.layout_version = $1 " +
        "AND r.pdf_layout_version IS NOT NULL " +
        "AND r.pdf_layout_version IS DISTINCT FROM a.layout_version " +
        "AND s.declined_layout_version IS DISTINCT FROM a.layout_version) )",
    );
    // EXACTLY ONE PARAMETER, the caller's own constant, and it lands inside
    // the fence equality and nowhere else. The bare form of this clause,
    // comparing the stored renderer against the process constant with no
    // active row to agree on, is what made two builds overlapping during a
    // deploy alternate uploads into the client's folder; a second parameter
    // appearing here means somebody inlined the constant into a comparison
    // the fence does not guard.
    expect(params).toEqual(["process-constant"]);
  });

  it("takes every alias from its arguments, so the two arms can differ", () => {
    // The marking statement asks this question twice about the same row under
    // two different names: `s` joined to `r` in the INSERT arm, and the bare
    // table name correlated to `r2` inside the ON CONFLICT arm. A fragment that
    // hardcoded either alias would render one arm invalid rather than wrong,
    // which is at least loud, but a fragment that hardcoded the TABLE would
    // render both arms valid and make the ON CONFLICT arm ask about a
    // different row than the one it is updating.
    const { sql: text } = render(
      reportIsBehind(
        sql.raw("report_dropbox_syncs"),
        sql.raw("r2"),
        sql.raw("p2"),
        sql.raw("a2"),
        "process-constant",
      ),
    );

    expect(text).toContain("report_dropbox_syncs.synced_layout_version");
    expect(text).toContain("report_dropbox_syncs.synced_project_name");
    expect(text).toContain("report_dropbox_syncs.declined_layout_version");
    expect(text).toContain("r2.pdf_layout_version");
    expect(text).toContain("p2.name");
    expect(text).toContain("a2.layout_version");
    expect(text).not.toContain(" s.");
    expect(text).not.toContain(" r.");
    expect(text).not.toContain(" p.");
    expect(text).not.toContain(" a.");
  });
});

describe("sweeperMayServe", () => {
  it("renders the whole predicate, both clauses and both operators", () => {
    const { sql: text, params } = render(sweeperMayServe(sql.raw("s")));

    // THE WHOLE STRING, for the reason at the top of this file. `toContain`
    // cannot see `<` become `<=`, which would let a report one failure past the
    // cap back into the queue for ever, and it cannot see `retry_after`'s
    // comparison flip, which would serve only the reports that are parked.
    expect(text).toBe(
      "(\n       coalesce(s.permanent_failures, 0) < $1\n   AND coalesce(s.retry_after, '-infinity'::timestamp) < (now() AT TIME ZONE 'UTC')\n  )",
    );
    // The cap arrives as a bound parameter, from the schema, not inlined.
    expect(params).toEqual([MAX_PERMANENT_SYNC_FAILURES]);
  });

  it("takes the alias it is given, so two statements can use two aliases", () => {
    expect(render(sweeperMayServe(sql.raw("x"))).sql).toContain(
      "coalesce(x.permanent_failures, 0)",
    );
  });

  it("coalesces the failure count, which is what makes a missing sync row visible", () => {
    // The watchdog LEFT JOINs the sync row so it can see a report that has none,
    // which is what a broken marking statement leaves behind. Without the
    // coalesce that comparison is NULL, the row is filtered out, and the one
    // state with no other signal anywhere becomes invisible here too. Asserted
    // rather than left to the whole-string pin so the reason travels with it.
    expect(render(sweeperMayServe(sql.raw("s"))).sql).toContain(
      "coalesce(s.permanent_failures, 0)",
    );
  });
});

describe("undeliverable", () => {
  it("renders the whole predicate", () => {
    const { sql: text, params } = render(undeliverable(sql.raw("s")));

    expect(text).toBe("(\n    coalesce(s.permanent_failures, 0) >= $1\n  )");
    expect(params).toEqual([MAX_PERMANENT_SYNC_FAILURES]);
  });

  it("is NOT the negation of sweeperMayServe, and that is the point", () => {
    // `sweeperMayServe` is also false for a report merely sitting out a
    // backoff, which is a healthy state. An alarm built on its negation would
    // fire on every ordinary retry. These two are asked separately because the
    // middle ground, waiting correctly, belongs to neither.
    const served = render(sweeperMayServe(sql.raw("s"))).sql;
    const terminal = render(undeliverable(sql.raw("s"))).sql;

    expect(served).toContain("retry_after");
    expect(terminal).not.toContain("retry_after");
  });

  it("uses the same cap the two fragments share", () => {
    // Renamed after review. The old name promised agreement with `deadLetter`,
    // which writes the column this reads, and asserted nothing of the sort:
    // both fragments read one import in one file, so they can only differ if
    // somebody types a literal. Changing `deadLetter` to write the cap minus
    // one left it green. What it really pins is the literal, which is worth
    // keeping under an honest name; `deadLetter`'s own value is executed by the
    // SQL gate, which is the only place it can be.
    expect(render(undeliverable(sql.raw("s"))).params).toEqual(
      render(sweeperMayServe(sql.raw("s"))).params,
    );
  });
});
