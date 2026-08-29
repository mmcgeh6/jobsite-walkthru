import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  probeDatabase,
  probeDatabaseOnce,
  resetDatabaseHealthCache,
  realProbeDeps,
  HEALTH_PROBE_TIMEOUT_MS,
  HEALTH_CACHE_MS,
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
 */
function deferredDeps(timeoutMs: number) {
  let settle: { ok: () => void; fail: (err: unknown) => void } | undefined;
  const calls = { n: 0 };
  const deps: DatabaseProbeDeps = {
    timeoutMs,
    query: () => {
      calls.n += 1;
      return new Promise((resolve, reject) => {
        settle = { ok: () => resolve(undefined), fail: reject };
      });
    },
  };
  return { deps, calls, settleNow: () => settle };
}

beforeEach(() => resetDatabaseHealthCache());
afterEach(() => {
  resetDatabaseHealthCache();
  vi.restoreAllMocks();
});

describe("probeDatabaseOnce", () => {
  it("answers ok when the pool serves the statement", async () => {
    await expect(
      probeDatabaseOnce({ timeoutMs: 50, query: async () => undefined }),
    ).resolves.toBe("ok");
  });

  it("answers refused when the database says no", async () => {
    await expect(
      probeDatabaseOnce({
        timeoutMs: 50,
        query: () => Promise.reject(new Error("ECONNREFUSED")),
      }),
    ).resolves.toBe("refused");
  });

  it("answers no-answer when the statement never comes back", async () => {
    const { deps } = deferredDeps(10);
    await expect(probeDatabaseOnce(deps)).resolves.toBe("no-answer");
  });

  /**
   * REFUSED AND NO-ANSWER ARE DIFFERENT ANSWERS TO THE SAME UNWELL DATABASE,
   * and this is the assertion that fails if somebody collapses them. Both
   * branches are "the probe did not succeed"; only one of them is a reason to
   * restart the instance, and a single `catch` covering both would report a
   * refusal as a wedge and put a database outage into a restart loop.
   */
  it("does not give a refusal the answer it gives a wedge", async () => {
    const refused = await probeDatabaseOnce({
      timeoutMs: 50,
      query: () => Promise.reject(new Error("nope")),
    });
    const { deps } = deferredDeps(10);
    const wedged = await probeDatabaseOnce(deps);
    expect(refused).not.toBe(wedged);
  });

  /**
   * THE RACE IS WON BY THE TIMER, NOT SURVIVED BY IT. A bound implemented as
   * "await the query, then check the clock" answers the same value for a query
   * that returns late, and would hang for one that never returns at all. This
   * asserts the probe resolved while the query was still outstanding.
   */
  it("returns before the statement has settled, rather than after it", async () => {
    const { deps, settleNow } = deferredDeps(10);
    const answer = await probeDatabaseOnce(deps);
    expect(answer).toBe("no-answer");
    // Still outstanding: nothing has resolved or rejected it yet.
    expect(settleNow()).toBeDefined();
  });

  /**
   * THE ONE THAT WOULD TAKE THE PROCESS DOWN.
   *
   * When the timer wins, the query is still in flight and will settle later. If
   * its rejection reaches a promise with no handler, Node raises
   * `unhandledRejection`, and this service runs with that fatal. So the failure
   * this guards is not a wrong health answer, it is the health check killing
   * the instance it exists to keep alive.
   *
   * Asserted by listening for the event rather than by reading the source,
   * because the property is about when the handler is ATTACHED and no
   * arrangement of the same lines is visible to an assertion on the result.
   */
  it("does not raise an unhandled rejection when the wedge later fails", async () => {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => seen.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { deps, settleNow } = deferredDeps(10);
      expect(await probeDatabaseOnce(deps)).toBe("no-answer");
      settleNow()?.fail(new Error("connection terminated unexpectedly"));
      // Two turns of the microtask and macrotask queues: Node reports an
      // unhandled rejection after the microtask queue drains.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seen).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  /**
   * A timer left running holds the event loop open for the whole bound after
   * an answer that already arrived, which makes a clean shutdown wait three
   * seconds for a probe that finished immediately.
   */
  it("clears its timer once the statement answers", async () => {
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    await probeDatabaseOnce({ timeoutMs: 50, query: async () => undefined });
    expect(cleared).toHaveBeenCalled();
  });
});

describe("the cache and the single flight", () => {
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
   * Asserted against the exported window rather than a literal, so the two
   * move together. A test that hard-codes 1000 keeps passing on the day the
   * constant changes, which is the drift that matters here: a longer window
   * delays every failure the host is waiting to count.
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
   * SINGLE FLIGHT IS NOT THE CACHE, and this is the test that separates them.
   * Inside the first probe's own window there is no result to cache yet, so a
   * cache-only implementation lets every concurrent request start its own
   * query. That window is at its widest in exactly the case this route exists
   * for: a wedge, where the probe takes the full bound and requests pile up
   * behind it against a pool that is already exhausted.
   */
  it("collapses concurrent callers onto one query while it is in flight", async () => {
    const { deps, calls } = deferredDeps(30);
    const all = Promise.all([
      probeDatabase(deps),
      probeDatabase(deps),
      probeDatabase(deps),
    ]);
    expect(await all).toEqual(["no-answer", "no-answer", "no-answer"]);
    expect(calls.n).toBe(1);
  });

  it("asks again after an in-flight probe has finished", async () => {
    const { deps, calls } = deferredDeps(10);
    await probeDatabase(deps);
    resetDatabaseHealthCache();
    await probeDatabase(deps);
    expect(calls.n).toBe(2);
  });
});

describe("the bound", () => {
  /**
   * THE FLOOR, DERIVED FROM THE TWO CONSTANTS THAT SET IT RATHER THAN
   * RESTATED AS A NUMBER.
   *
   * A blocked event loop delays this probe's own timer, so a bound underneath
   * the longest block fires on a healthy instance. `ensure-fresh-pdf.ts`
   * measures one synchronous render at 184ms for twenty-five findings with
   * photographs, and its cap bounds queue DEPTH rather than block length, so
   * renders serialise: a Dropbox tick walks SYNC_MAX_ATTEMPTS_PER_TICK reports
   * and MAX_CONCURRENT_RENDERS download-driven renders can queue behind them.
   *
   * Importing both means raising either one fails this test instead of
   * silently eating the margin. A literal 920 would not.
   */
  const LONGEST_MEASURED_RENDER_MS = 184;
  const WORST_BLOCKING_BURST_MS =
    (SYNC_MAX_ATTEMPTS_PER_TICK + MAX_CONCURRENT_RENDERS) *
    LONGEST_MEASURED_RENDER_MS;

  it("clears the worst blocking burst those two caps allow", () => {
    expect(HEALTH_PROBE_TIMEOUT_MS).toBeGreaterThan(
      3 * WORST_BLOCKING_BURST_MS,
    );
  });

  /**
   * THE CEILING, AND IT IS THE HOST'S NUMBER RATHER THAN A PREFERENCE. The
   * host stops waiting for a health check after five seconds and scores it a
   * failure itself. A bound at or past that is never read, so the refusal
   * answered 200 would never reach it and every database outage would become
   * the restart loop this design exists to avoid.
   */
  const HOST_HEALTH_CHECK_TIMEOUT_MS = 5_000;

  it("answers before the host stops waiting, or the 200 on a refusal is never read", () => {
    expect(HEALTH_PROBE_TIMEOUT_MS).toBeLessThan(HOST_HEALTH_CHECK_TIMEOUT_MS);
  });

  /**
   * The two ends have to leave a gap at all. Asserted separately because the
   * pair above can BOTH pass while describing an empty range if somebody
   * changes the render caps enough, and an empty range means there is no
   * defensible value and the derivation needs redoing rather than nudging.
   */
  it("leaves a range for the bound to sit in", () => {
    expect(3 * WORST_BLOCKING_BURST_MS).toBeLessThan(
      HOST_HEALTH_CHECK_TIMEOUT_MS,
    );
  });

  /**
   * The cache must not outlive the bound, or a wedge one probe detected is
   * served as a stale answer to the next and the host's consecutive count
   * never climbs.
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
   * THE PROBE GOES THROUGH THE SHARED POOL, which is the acceptance criterion
   * a fresh connection would silently defeat: an exhausted pool is the most
   * likely wedge, and a probe holding its own connection answers `ok` while
   * every request in the product is queued behind it.
   *
   * Read off the function's source, because the property is WHICH object is
   * called and there is no observable difference at the boundary: a probe on a
   * private client returns the identical value on the healthy path this suite
   * can reach without a database.
   */
  it("asks the shared pool, not a connection of its own", () => {
    const source = realProbeDeps.query.toString();
    expect(source).toContain("pool.query");
    expect(source).not.toContain("connect");
    expect(source).not.toContain("new Pool");
  });
});
