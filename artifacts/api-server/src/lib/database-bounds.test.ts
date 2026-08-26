import { describe, expect, it } from "vitest";
import {
  pool,
  STATEMENT_TIMEOUT_MS,
  IDLE_IN_TRANSACTION_TIMEOUT_MS,
} from "@workspace/db";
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
    expect(pool.options.idle_in_transaction_session_timeout).toBe(
      IDLE_IN_TRANSACTION_TIMEOUT_MS,
    );
  });

  /**
   * `pg` tests each of these for TRUTHINESS before putting it in the startup
   * packet, so a zero, a NaN or an empty string is silently not transmitted and
   * the server keeps its default of no limit at all. That failure is invisible:
   * the pool works, every query succeeds, and the bound simply is not there.
   */
  it("are values pg will actually transmit", () => {
    for (const [name, value] of [
      ["statement_timeout", STATEMENT_TIMEOUT_MS],
      ["idle_in_transaction_session_timeout", IDLE_IN_TRANSACTION_TIMEOUT_MS],
    ] as const) {
      expect(Number.isInteger(value), name).toBe(true);
      expect(value, name).toBeGreaterThan(0);
      // The property pg itself branches on.
      expect(Boolean(value), name).toBe(true);
    }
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
    expect(IDLE_IN_TRANSACTION_TIMEOUT_MS).toBeLessThan(
      HEARTBEAT_STALE_AFTER_MS,
    );
    // At most two of the six allowed misses can be spent by one statement.
    expect(STATEMENT_TIMEOUT_MS * 3).toBeLessThanOrEqual(
      HEARTBEAT_STALE_AFTER_MS,
    );
    expect(HEARTBEAT_STALE_AFTER_MS / HEARTBEAT_INTERVAL_MS).toBe(6);
  });

  /**
   * The measured ceiling. The heaviest statement this product issues is the
   * orphan sweep's keep set, and against real production data it executes in
   * 2.84ms. The bound is not a bound on slow work, and this pins the headroom
   * so a future edit cannot quietly turn it into one.
   */
  it("leaves the measured worst case orders of magnitude of headroom", () => {
    const MEASURED_HEAVIEST_STATEMENT_MS = 2.84;
    expect(
      STATEMENT_TIMEOUT_MS / MEASURED_HEAVIEST_STATEMENT_MS,
    ).toBeGreaterThan(1000);
  });

  /**
   * The other per-operation bound in this pipeline answers the same question
   * about a subprocess. They are not required to be equal for anything to
   * work; this fails if they diverge so that the divergence is a decision
   * somebody made rather than one that happened.
   */
  it("agrees with the pipeline's other per-operation bound", () => {
    expect(STATEMENT_TIMEOUT_MS).toBe(FFMPEG_TIMEOUT_MS);
  });
});
