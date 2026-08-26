import { describe, expect, it } from "vitest";
import {
  pool,
  STATEMENT_TIMEOUT_MS,
  IDLE_IN_TRANSACTION_TIMEOUT_MS,
  KEEPALIVE_INITIAL_DELAY_MS,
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
   * The two bounds are meant to be one number and the comment beside them says
   * so, but every other check here treats them separately, so a second literal
   * could drift from the first with this file still green. The ffmpeg bound
   * already gets this treatment for the same reason.
   */
  it("keeps the idle bound equal to the statement bound", () => {
    expect(IDLE_IN_TRANSACTION_TIMEOUT_MS).toBe(STATEMENT_TIMEOUT_MS);
  });

  /**
   * THE BOUNDS ABOVE ARE ENFORCED BY THE SERVER, so they enforce nothing when
   * the server is gone. A failover with queries in flight leaves every socket
   * waiting on a reply that will never arrive, with no statement timer running
   * anywhere. `keepAlive` is the only thing in this configuration that turns
   * that into an error, so its absence would reopen the exact hang the
   * statement bound was added to close, while every other assertion in this
   * file still passed.
   */
  it("probes a dead peer, because a server-side bound cannot", () => {
    expect(pool.options.keepAlive).toBe(true);
    expect(pool.options.keepAliveInitialDelayMillis).toBe(
      KEEPALIVE_INITIAL_DELAY_MS,
    );
    // Well under the statement bound: the probes have to start long before
    // anything else in this configuration would have noticed.
    expect(KEEPALIVE_INITIAL_DELAY_MS).toBeLessThan(STATEMENT_TIMEOUT_MS);
  });

  /**
   * Stated as an assertion so it is a decision rather than an oversight. The
   * reasoning is in the pool's own comment: pg-pool's acquisition timeout
   * raises an error with no code, and the runner treats what it cannot
   * recognise as terminal, which deletes the walkthrough.
   */
  it("leaves connection acquisition unbounded, deliberately", () => {
    expect(pool.options.connectionTimeoutMillis).toBeFalsy();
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
