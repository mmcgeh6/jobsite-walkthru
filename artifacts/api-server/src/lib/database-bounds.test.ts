import { describe, expect, it } from "vitest";
import { pool, STATEMENT_TIMEOUT_MS, QUERY_TIMEOUT_MS } from "@workspace/db";
import { HEARTBEAT_STALE_AFTER_MS, HEARTBEAT_INTERVAL_MS } from "./job-runner";
import { FFMPEG_TIMEOUT_MS } from "./frame-extractor";

/**
 * THE POOL'S BOUNDS, AND THE RELATIONSHIP THAT MAKES THE NUMBER DEFENSIBLE.
 *
 * This file lives in the api-server rather than beside the pool for a reason
 * that is structural, not a preference: `@workspace/db` is a DEPENDENCY of this
 * package, so it cannot import the heartbeat's constants to check itself
 * against them. This is the only place both are visible at once, which is
 * exactly why the derivation is asserted here instead of being left to a
 * comment that nothing reads.
 */
describe("the pool's bounds", () => {
  /**
   * A CONSTANT IS NOT A CONFIGURATION. Exporting the number and passing it to
   * `new Pool` are two separate acts, and deleting the second leaves the first
   * in place with every other check in this file still green. This reads what
   * the pool was actually built with.
   */
  it("are on the pool itself, not merely declared", () => {
    expect(pool.options.statement_timeout).toBe(STATEMENT_TIMEOUT_MS);
  });

  /**
   * THE BOUNDS THAT WERE REJECTED, asserted absent so their absence is a
   * decision rather than an oversight. Each would end a wait with an error
   * carrying NO code, and this runner treats what it cannot recognise as
   * terminal, which deletes a walkthrough that cannot be re-filmed. The pool's
   * own comment carries the measurements and the full reasoning; this is the
   * check that stops one being added back without reading it.
   */
  it("carries no bound whose failure would be unclassifiable", () => {
    expect(pool.options.idle_in_transaction_session_timeout).toBeUndefined();
    expect(pool.options.connectionTimeoutMillis).toBeFalsy();
    expect(pool.options.keepAlive).toBeFalsy();
  });

  /**
   * THE CLIENT-SIDE COMPANION, and the ORDER is the design rather than a
   * detail. The server bound answers with a SQLSTATE the runner recognises and
   * turns into a requeue; this one raises an error with no code. Setting it
   * BELOW would make the unrecognisable failure the common one, so the whole
   * value of the pair is in the gap.
   */
  it("lets the server answer first, and only fires when none is coming", () => {
    expect(pool.options.query_timeout).toBe(QUERY_TIMEOUT_MS);
    expect(QUERY_TIMEOUT_MS).toBeGreaterThan(STATEMENT_TIMEOUT_MS);
  });

  /**
   * `pg` tests each of these for TRUTHINESS before putting it in the startup
   * packet, so a zero, a NaN or an empty string is silently not transmitted and
   * the server keeps its default of no limit at all. That failure is invisible:
   * the pool works, every query succeeds, and the bound simply is not there.
   */
  /**
   * `pg` tests the value for TRUTHINESS before putting it in the startup
   * packet, so a zero, a NaN or an empty string is silently not transmitted
   * and the server keeps its default of no limit at all. That failure is
   * invisible: the pool works, every query succeeds, and the bound is simply
   * not there. Read back off the pool rather than off the constant, so a
   * future `Number(process.env.X)` resolving to NaN is caught where it lands.
   */
  it("is a value pg will actually transmit", () => {
    const onPool = pool.options.statement_timeout;
    expect(Number.isInteger(onPool)).toBe(true);
    expect(onPool).toBeGreaterThan(0);
  });

  /**
   * THE DERIVATION. A statement may not outlive the window in which the
   * watchdog would already have called this run ownerless, and it must leave
   * most of the six-beat allowance for the misses that allowance exists for.
   * Written as arithmetic against the real constants rather than as a repeated
   * literal: restating 90000 here would pass on the day someone changes the
   * heartbeat and not this.
   */
  it("cannot outlast the liveness window the runner already defends", () => {
    expect(STATEMENT_TIMEOUT_MS).toBeLessThan(HEARTBEAT_STALE_AFTER_MS);
    // At most two of the six allowed misses can be spent by one statement.
    expect(STATEMENT_TIMEOUT_MS * 3).toBeLessThanOrEqual(
      HEARTBEAT_STALE_AFTER_MS,
    );
    expect(HEARTBEAT_STALE_AFTER_MS / HEARTBEAT_INTERVAL_MS).toBe(6);
  });

  /**
   * The measured ceiling, per STATEMENT rather than per sweep. The heaviest
   * single statement measured against real production data is the orphan
   * sweep's candidate keep set, one DISTINCT scan of the largest table, at
   * 3.31ms. This pins the headroom so a future edit cannot quietly turn a
   * stopped-detector into a bound on slow work.
   */
  it("leaves the measured worst case orders of magnitude of headroom", () => {
    const MEASURED_HEAVIEST_STATEMENT_MS = 3.31;
    expect(
      STATEMENT_TIMEOUT_MS / MEASURED_HEAVIEST_STATEMENT_MS,
    ).toBeGreaterThan(1000);
  });

  /**
   * A CEILING WITH A MECHANISM, not an equality. This began as
   * `expect(STATEMENT_TIMEOUT_MS).toBe(FFMPEG_TIMEOUT_MS)`, whose own comment
   * admitted the two are not required to be equal for anything to work.
   * Review pointed out what that costs: a future card tuning ffmpeg for a
   * longer walkthrough would fail a test named for the pool, and the cheapest
   * way to green it would be to edit the database constant, which is the
   * drift this file exists to prevent, pointed backwards. What is worth
   * holding is only that a single statement may not outlast the subprocess
   * bound, so raising ffmpeg alone is free and raising this one is not.
   */
  it("does not outlast the pipeline's subprocess bound", () => {
    expect(STATEMENT_TIMEOUT_MS).toBeLessThanOrEqual(FFMPEG_TIMEOUT_MS);
  });
});
