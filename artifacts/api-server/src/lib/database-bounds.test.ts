import { describe, expect, it } from "vitest";
import {
  pool,
  STATEMENT_TIMEOUT_MS,
  DB_KEEPALIVE_INITIAL_DELAY_MS,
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
  });

  /**
   * THE BOUNDS THAT WERE REJECTED, asserted absent so their absence is a
   * decision rather than an oversight. The pool's own comment carries the
   * measurements and the full reasoning; this is the check that stops one
   * being added back without reading it.
   *
   * THE STATED REASON HERE WAS STALE AND IS CORRECTED, because a test comment
   * that argues from an expired premise is how the wrong conclusion gets
   * re-derived. It used to say each of these ends a wait with an error carrying
   * no code, that this runner treats what it cannot recognise as terminal, and
   * that terminal deletes a walkthrough. The last two stopped being true when
   * the runner broadened its requeue to cover ANY failure under the attempt
   * cap. What still justifies leaving these unset is in the pool's comment.
   *
   * `keepAlive` HAS LEFT THIS LIST, and the two that remain are not there for
   * the same reason it was. It was asserted absent here, and that assertion is
   * what this file is for: it made switching it on a decision somebody had to
   * argue for rather than a line somebody could add. The argument is in the
   * pool's docblock, and what it turns on is that the emit which used to make a
   * dead socket fatal is now survivable. The two below still fail with an error
   * carrying no code, and neither has anything to catch.
   */
  it("carries no bound whose failure would be unclassifiable", () => {
    expect(pool.options.idle_in_transaction_session_timeout).toBeUndefined();
    expect(pool.options.connectionTimeoutMillis).toBeFalsy();
    // `query_timeout` is the third to be built and removed. It is the only
    // knob that fires when the server is gone, and it returns a client with an
    // abandoned in-flight query to the shared pool, because the query builder
    // releases a transaction's client without an error and pg-pool destroys
    // only on one. The pool's comment carries the trace.
    expect(pool.options.query_timeout).toBeFalsy();
  });

  /**
   * AN IDLE CLIENT DYING MUST NOT TAKE THE PROCESS WITH IT.
   *
   * pg-pool re-emits what an idle client throws as `pool.emit('error', ...)`,
   * and `error` is the one EventEmitter event that THROWS when nothing is
   * listening. A database restart or an idle-connection reaper drops every idle
   * socket at once, so without a listener the process dies while it is
   * otherwise healthy and serving.
   *
   * Asserted on the live pool rather than by reading the source, because the
   * property is whether a listener is ATTACHED to this object. It is the one
   * thing here that fails closed: everything else in this file asserts an
   * absence, and an absence is what deleting the listener would also produce.
   */
  it("has somewhere for a dying idle client to report, so it cannot crash the process", () => {
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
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
   * THE SOCKET REAPER MUST FINISH INSIDE THE WINDOW THE WATCHDOG WAITS, and
   * that relationship is the whole reason the keepalive delay is the number it
   * is. If detection outlasted `HEARTBEAT_STALE_AFTER_MS`, the run's heartbeat
   * would go stale on a dead socket first, and the watchdog would reclaim a row
   * whose own process is still about to fail and requeue it: two writers over
   * one job, which the run token exists to make safe but nobody should be
   * relying on here.
   *
   * THE TEN SECONDS ARE NOT OURS AND NOT THE KERNEL'S DEFAULTS. libuv pins
   * `TCP_KEEPINTVL` to one second and `TCP_KEEPCNT` to ten whenever keepalive
   * is enabled, so only the idle threshold comes from our constant, and a
   * derivation resting on the kernel's 75s x 9 would be wrong by more than an
   * order of magnitude. Written as arithmetic against the real constants: a
   * literal 40000 here would pass on the day someone changes the delay.
   */
  it("notices a dead socket before the watchdog calls the row ownerless", () => {
    const LIBUV_PROBE_TRAIN_MS = 10 * 1_000;
    expect(DB_KEEPALIVE_INITIAL_DELAY_MS + LIBUV_PROBE_TRAIN_MS).toBeLessThan(
      HEARTBEAT_STALE_AFTER_MS,
    );
  });

  /**
   * AND IT NEEDS A FLOOR, which the ceiling above cannot supply: a delay of one
   * millisecond satisfies every other assertion in this file. What a floor buys
   * is tolerance of a transient blip, and the tolerance is smaller than it
   * looks. Once probing starts, libuv's pinned one-second interval and ten
   * retries mean TEN SECONDS of continuous loss ends the connection, where the
   * kernel's own 75s x 9 would have ridden it out. The delay is what keeps a
   * connection out of that train while it is doing ordinary work.
   *
   * Measured against the longest a checked-out client is held across local
   * work in this product, 78.2ms for a 12MP phone photo, the same figure the
   * pool's rejected `idle_in_transaction` bound was weighed against. Two orders
   * of magnitude, and stated as a ratio for the same reason the statement
   * bound's headroom is: a literal passes on the day someone moves the other
   * number.
   */
  it("leaves ordinary work orders of magnitude short of the probe train", () => {
    const MEASURED_LONGEST_CLIENT_HOLD_MS = 78.2;
    expect(
      DB_KEEPALIVE_INITIAL_DELAY_MS / MEASURED_LONGEST_CLIENT_HOLD_MS,
    ).toBeGreaterThan(100);
  });

  /**
   * A ZERO WOULD NOT DISABLE IT, IT WOULD HIDE IT. Node reads a zero delay as
   * "leave the idle threshold alone", which is the kernel's two hours, so the
   * option stays enabled, every assertion about its presence stays green, and
   * detection quietly moves out of every window this file reasons about. Same
   * failure shape as the truthiness check above, one layer down.
   */
  it("keeps a keepalive delay that actually shortens the idle threshold", () => {
    expect(pool.options.keepAlive).toBe(true);
    expect(pool.options.keepAliveInitialDelayMillis).toBe(
      DB_KEEPALIVE_INITIAL_DELAY_MS,
    );
    expect(DB_KEEPALIVE_INITIAL_DELAY_MS).toBeGreaterThan(0);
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
