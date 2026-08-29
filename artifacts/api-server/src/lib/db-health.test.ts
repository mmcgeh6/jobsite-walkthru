import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { pool } from "@workspace/db";
import {
  probeDatabase,
  probeDatabaseOnce,
  resetDatabaseHealthCache,
  shouldAskForRestart,
  realProbeDeps,
  HEALTH_PROBE_TIMEOUT_MS,
  HEALTH_CACHE_MS,
  RESTART_GRACE_MS,
  type DatabaseProbeDeps,
} from "./db-health";
import { SYNC_MAX_ATTEMPTS_PER_TICK } from "./dropbox-sync-runner";
import { MAX_CONCURRENT_RENDERS } from "./ensure-fresh-pdf";

/**
 * A probe whose query the test settles by hand.
 *
 * `never` is the case that matters and the one a resolved-later fake cannot
 * model: the wedge is a query that does not come back at all, and a test that
 * resolves it after the bound is testing a slow answer instead.
 *
 * `settled` tracks whether the query has actually FINISHED, because the handle
 * that would settle it is assigned when the query is DISPATCHED and stays
 * assigned afterwards. An earlier version of this file asserted on that handle
 * and so asserted nothing at all; a review built the mutant and measured it.
 */
function deferredDeps(timeoutMs: number) {
  let settle: { ok: () => void; fail: (err: unknown) => void } | undefined;
  const state = { calls: 0, settled: false };
  const deps: DatabaseProbeDeps = {
    timeoutMs,
    query: () => {
      state.calls += 1;
      return new Promise((resolve, reject) => {
        settle = {
          ok: () => {
            state.settled = true;
            resolve(undefined);
          },
          fail: (err) => {
            state.settled = true;
            reject(err);
          },
        };
      });
    },
  };
  return { deps, state, settle: () => settle };
}

/** A driver error as drizzle delivers one: the SQLSTATE lives on `.cause`. */
function wrapped(code: string) {
  const driver = Object.assign(new Error("db said no"), { code });
  return Object.assign(new Error("Failed query: select 1"), { cause: driver });
}

beforeEach(() => resetDatabaseHealthCache());
afterEach(() => {
  resetDatabaseHealthCache();
  vi.restoreAllMocks();
});

describe("probeDatabaseOnce", () => {
  it("answers ok when the pool serves the statement", async () => {
    const attempt = probeDatabaseOnce({
      timeoutMs: 50,
      query: async () => undefined,
    });
    await expect(attempt.health).resolves.toBe("ok");
  });

  it("answers degraded when the database says no", async () => {
    const attempt = probeDatabaseOnce({
      timeoutMs: 50,
      query: () => Promise.reject(new Error("ECONNREFUSED")),
    });
    await expect(attempt.health).resolves.toBe("degraded");
  });

  it("answers wedged when the statement never comes back", async () => {
    const { deps } = deferredDeps(10);
    await expect(probeDatabaseOnce(deps).health).resolves.toBe("wedged");
  });

  /**
   * THE ONE PLACE FAILURE SPEED GIVES THE WRONG ANSWER. `too many connections`
   * arrives immediately, so speed alone calls it somebody else's problem. If
   * this process is the one holding them, a restart is exactly the fix, and
   * calling it degraded leaves it leaking while the host is told all is well.
   *
   * Driven through a WRAPPED error, the way drizzle actually delivers one, so
   * this also pins that the classifier reads the cause chain rather than the
   * top-level error.
   */
  it("treats too many connections as a wedge, not a refusal", async () => {
    const attempt = probeDatabaseOnce({
      timeoutMs: 50,
      query: () => Promise.reject(wrapped("53300")),
    });
    await expect(attempt.health).resolves.toBe("wedged");
  });

  it("still calls an ordinary SQLSTATE a refusal", async () => {
    const attempt = probeDatabaseOnce({
      timeoutMs: 50,
      query: () => Promise.reject(wrapped("28P01")),
    });
    await expect(attempt.health).resolves.toBe("degraded");
  });

  /**
   * THE RACE IS WON BY THE TIMER, NOT SURVIVED BY IT. A bound implemented as
   * "await the query, then check the clock" gives the same answer for a query
   * that returns late and hangs for ever on one that never returns at all.
   *
   * Asserted on whether the query has actually SETTLED rather than on the
   * handle that would settle it, which is assigned at dispatch either way.
   */
  it("answers while the statement is still outstanding", async () => {
    const { deps, state } = deferredDeps(10);
    await expect(probeDatabaseOnce(deps).health).resolves.toBe("wedged");
    expect(state.settled).toBe(false);
  });

  /**
   * The abandoned query's outcome stays readable after the race is lost, which
   * is what the caller uses to know a slot in the pool is still occupied. A
   * `settled` that rejected would be an unhandled rejection at that caller, and
   * this process treats those as fatal.
   */
  it("exposes the abandoned query's finish without ever rejecting", async () => {
    const { deps, settle, state } = deferredDeps(10);
    const attempt = probeDatabaseOnce(deps);
    await expect(attempt.health).resolves.toBe("wedged");
    settle()?.fail(new Error("connection terminated unexpectedly"));
    await expect(attempt.settled).resolves.toBeUndefined();
    expect(state.settled).toBe(true);
  });

  /**
   * A timer left running holds the event loop open for the whole bound after an
   * answer that already arrived, so a clean shutdown waits three seconds for a
   * probe that finished immediately.
   *
   * Asserted on the timer's own IDENTIFIER rather than on "clearTimeout was
   * called at all", which `clearTimeout(undefined)` satisfies while leaving the
   * real timer live.
   */
  it("clears the timer it created, by id", async () => {
    const created: unknown[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      void fn;
      const id = { timer: created.length };
      created.push(id);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    const cleared = vi
      .spyOn(globalThis, "clearTimeout")
      .mockImplementation(() => undefined);

    await probeDatabaseOnce({ timeoutMs: 50, query: async () => undefined })
      .health;

    expect(created).toHaveLength(1);
    expect(cleared).toHaveBeenCalledWith(created[0]);
  });
});

describe("the cache, the single flight, and the abandoned query", () => {
  it("reuses an answer inside the window instead of asking again", async () => {
    let n = 0;
    const deps: DatabaseProbeDeps = {
      timeoutMs: 50,
      query: async () => {
        n += 1;
      },
    };
    let clock = 1_000;
    const now = () => clock;
    expect(await probeDatabase(deps, now)).toBe("ok");
    clock += HEALTH_CACHE_MS - 1;
    expect(await probeDatabase(deps, now)).toBe("ok");
    expect(n).toBe(1);
  });

  /**
   * Asserted against the exported window rather than a literal, so the two move
   * together. A test that hard-codes 1000 keeps passing on the day the constant
   * changes, which is the drift that matters: a longer window delays every
   * failure the host is waiting to count.
   */
  it("asks again once the window has passed", async () => {
    let n = 0;
    const deps: DatabaseProbeDeps = {
      timeoutMs: 50,
      query: async () => {
        n += 1;
      },
    };
    let clock = 1_000;
    const now = () => clock;
    await probeDatabase(deps, now);
    clock += HEALTH_CACHE_MS;
    await probeDatabase(deps, now);
    expect(n).toBe(2);
  });

  /**
   * A clock that steps BACKWARDS must not freeze the answer. `Date.now()` is
   * not monotonic, and a negative age passes a naive `age < window` test, so a
   * stale `ok` would hide a real wedge for the length of the correction.
   */
  it("does not treat a backwards clock step as a fresh answer", async () => {
    let n = 0;
    const deps: DatabaseProbeDeps = {
      timeoutMs: 50,
      query: async () => {
        n += 1;
      },
    };
    let clock = 10_000;
    const now = () => clock;
    await probeDatabase(deps, now);
    clock -= 120_000;
    await probeDatabase(deps, now);
    expect(n).toBe(2);
  });

  /**
   * SINGLE FLIGHT IS NOT THE CACHE, and this is the test that separates them.
   * Inside the first probe's own window there is no result to cache yet, so a
   * cache-only implementation lets every concurrent request start its own
   * query. That window is at its widest in exactly the case this route exists
   * for: a wedge, where the probe takes the full bound and requests pile up
   * behind a pool that is already struggling.
   */
  it("collapses concurrent callers onto one query while it is in flight", async () => {
    const { deps, state } = deferredDeps(30);
    const all = Promise.all([
      probeDatabase(deps),
      probeDatabase(deps),
      probeDatabase(deps),
    ]);
    expect(await all).toEqual(["wedged", "wedged", "wedged"]);
    expect(state.calls).toBe(1);
  });

  /**
   * THE CHECK MUST NOT BECOME THE OUTAGE, which is the sharpest thing a review
   * found here. `pg` cannot cancel a query, so an abandoned probe keeps its slot
   * in the pool's pending queue. Probing again every bound-plus-cache would
   * start a fresh one every four seconds, and ten of those occupy every client
   * in a pool of ten: the health check would exhaust the pool it exists to
   * watch, having found it merely slow.
   *
   * Driven well past the cache window, so the only thing that can stop the
   * second query is the abandonment guard.
   */
  it("does not start a second query while one it gave up on is outstanding", async () => {
    const { deps, state } = deferredDeps(10);
    let clock = 1_000;
    const now = () => clock;
    expect(await probeDatabase(deps, now)).toBe("wedged");
    clock += HEALTH_CACHE_MS * 10;
    expect(await probeDatabase(deps, now)).toBe("wedged");
    expect(state.calls).toBe(1);
  });

  /**
   * And it must let go once that query finally lands, or one wedge would make
   * the instance report wedged for the life of the process and a recovery would
   * never be noticed.
   */
  it("probes again once the abandoned query finally settles", async () => {
    const { deps, state, settle } = deferredDeps(10);
    let clock = 1_000;
    const now = () => clock;
    expect(await probeDatabase(deps, now)).toBe("wedged");
    settle()?.ok();
    await new Promise((resolve) => setTimeout(resolve, 5));
    clock += HEALTH_CACHE_MS * 10;
    await probeDatabase(deps, now);
    expect(state.calls).toBe(2);
  });

  /**
   * Reset cannot cancel the probe it invalidates, so a pre-reset answer must
   * not be published as a fresh one afterwards. Without the generation counter
   * the stale value lands in the cache stamped with the CURRENT time, which is
   * how one test's probe decides another test's assertion.
   */
  /**
   * The same guard one branch further on, which a review found missing.
   *
   * THE PROBE MUST STILL BE IN FLIGHT WHEN THE RESET HAPPENS, and the first
   * version of this test awaited it first, so the write it exists to catch had
   * already happened and the reset simply cleared it. Measured: the mutation
   * survived. The handler runs when the RACE resolves, so the reset has to land
   * inside that window.
   *
   * Unguarded, the pre-reset probe re-arms the abandonment flag behind the
   * reset, and the next call answers `wedged` off that flag without probing at
   * all: a fresh probe against a perfectly healthy database never runs.
   */
  it("does not let a probe from before a reset re-arm the abandonment guard", async () => {
    const { deps } = deferredDeps(30);
    const wedging = probeDatabase(deps);
    resetDatabaseHealthCache();
    expect(await wedging).toBe("wedged");
    // Let the pre-reset probe's own bookkeeping run.
    await new Promise((resolve) => setTimeout(resolve, 20));

    const healthy = { calls: 0 };
    const fresh: DatabaseProbeDeps = {
      timeoutMs: 50,
      query: async () => {
        healthy.calls += 1;
      },
    };
    expect(await probeDatabase(fresh)).toBe("ok");
    expect(healthy.calls).toBe(1);
  });

  it("does not let a probe from before a reset write the cache after it", async () => {
    const { deps, settle } = deferredDeps(5_000);
    const stale = probeDatabase(deps);
    resetDatabaseHealthCache();

    const healthy: DatabaseProbeDeps = {
      timeoutMs: 50,
      query: async () => undefined,
    };
    expect(await probeDatabase(healthy)).toBe("ok");

    settle()?.fail(new Error("late"));
    await stale.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(await probeDatabase(healthy)).toBe("ok");
  });
});

describe("shouldAskForRestart", () => {
  it("asks when a long-running process is wedged", () => {
    expect(shouldAskForRestart("wedged", RESTART_GRACE_MS + 1)).toBe(true);
  });

  /**
   * THE LOOP GUARD, AND THE REASON IT EXISTS. Failure speed alone says a wedge
   * is process-local, and a network path that drops packets rather than
   * refusing them hangs the connect and reads exactly the same while a restart
   * cannot possibly help. A process this young has just been restarted; asking
   * again is the loop.
   */
  it("does not ask again from a process that has only just started", () => {
    expect(shouldAskForRestart("wedged", RESTART_GRACE_MS - 1)).toBe(false);
  });

  it("never asks on a healthy or a merely degraded answer, at any age", () => {
    for (const uptime of [0, RESTART_GRACE_MS * 100]) {
      expect(shouldAskForRestart("ok", uptime)).toBe(false);
      expect(shouldAskForRestart("degraded", uptime)).toBe(false);
    }
  });

  /**
   * The grace has to outlast a restart, or the fresh process is already past it
   * by the time the host probes again and the guard suppresses nothing. A
   * restart plus boot is tens of seconds.
   */
  it("outlasts a restart by enough for the guard to still be in effect", () => {
    expect(RESTART_GRACE_MS).toBeGreaterThan(60_000);
  });
});

describe("the bound", () => {
  /**
   * THE FLOOR, DERIVED FROM THE TWO CONSTANTS THAT SET IT RATHER THAN RESTATED.
   *
   * A blocked event loop delays this probe's own timer, so a bound underneath
   * the longest block fires on a healthy instance. `ensure-fresh-pdf.ts`
   * measures one synchronous render at 184ms for twenty-five findings with
   * photographs, and its cap bounds queue DEPTH rather than block length, so
   * renders serialise: a Dropbox tick walks SYNC_MAX_ATTEMPTS_PER_TICK reports
   * and MAX_CONCURRENT_RENDERS download-driven renders can queue behind them.
   *
   * Importing both means raising either fails this test instead of silently
   * eating the margin. The 184 is a benchmark rather than a bound and is the
   * weak half; what actually carries a false restart is the host needing 60
   * seconds of CONSECUTIVE failures, which this margin is not asked to cover on
   * its own.
   */
  const LONGEST_MEASURED_RENDER_MS = 184;
  const WORST_BLOCKING_BURST_MS =
    (SYNC_MAX_ATTEMPTS_PER_TICK + MAX_CONCURRENT_RENDERS) *
    LONGEST_MEASURED_RENDER_MS;

  it("clears the worst blocking burst those two caps allow", () => {
    expect(HEALTH_PROBE_TIMEOUT_MS).toBeGreaterThan(WORST_BLOCKING_BURST_MS);
  });

  /**
   * THE CEILING IS THE HOST'S NUMBER, not a preference: it stops waiting for a
   * health check after five seconds. Cited rather than enforced, because
   * nothing in this repository can read the host's setting.
   */
  const HOST_HEALTH_CHECK_TIMEOUT_MS = 5_000;

  it("answers before the host stops waiting", () => {
    expect(HEALTH_PROBE_TIMEOUT_MS).toBeLessThan(HOST_HEALTH_CHECK_TIMEOUT_MS);
  });

  it("leaves a range for the bound to sit in", () => {
    expect(WORST_BLOCKING_BURST_MS).toBeLessThan(HOST_HEALTH_CHECK_TIMEOUT_MS);
  });

  /**
   * The cache must not outlive the bound, or a wedge one probe detected is
   * served as a stale answer to the next and the host's consecutive count never
   * climbs.
   */
  it("does not cache for longer than a probe takes to fail", () => {
    expect(HEALTH_CACHE_MS).toBeLessThan(HEALTH_PROBE_TIMEOUT_MS);
  });
});

describe("the real dependencies", () => {
  /**
   * A CONSTANT IS NOT A CONFIGURATION, the same argument
   * `database-bounds.test.ts` makes about the pool: exporting the number and
   * passing it to the probe are two separate acts, and deleting the second
   * leaves every check above green while the route runs unbounded.
   */
  it("carries the exported bound rather than one of its own", () => {
    expect(realProbeDeps.timeoutMs).toBe(HEALTH_PROBE_TIMEOUT_MS);
  });

  /**
   * THE PROBE ASKS THE SHARED POOL, asserted by IDENTITY rather than by reading
   * the source.
   *
   * The first version scanned `realProbeDeps.query.toString()` for the word
   * `pool`, which a review pointed out sees the identifier and not the binding:
   * a private module-level pool of the same name passed every assertion. It
   * matters because a probe holding its own connection answers `ok` while every
   * request in the product is queued behind an exhausted pool, which is a false
   * instrument rather than a check.
   *
   * Spying on the exported pool's own method proves WHICH object is called, and
   * opens no connection.
   */
  it("asks the exported pool object itself", async () => {
    const query = vi.spyOn(pool, "query").mockResolvedValue(undefined as never);
    await realProbeDeps.query();
    expect(query).toHaveBeenCalledTimes(1);
  });
});
