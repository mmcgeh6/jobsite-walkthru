import { describe, expect, it, vi } from "vitest";
import {
  startVideoSweep,
  VIDEO_SWEEP_INTERVAL_MS,
  KEPT_VIDEO_CEILING_MS,
} from "./video-sweep-boot";

const log = () => ({ warn: vi.fn(), error: vi.fn() });

describe("the repeating video reclaimer", () => {
  /**
   * THE WHOLE POINT OF THE FILE. Before this the reclaimer ran at boot alone,
   * so a kept walkthrough survived until somebody deployed. Every other
   * assertion here is about behaving well on a tick; this is the one that says
   * a tick happens at all.
   */
  it("schedules itself, at the interval it publishes", () => {
    const setIntervalFn = vi.fn((_fn: () => void, _ms: number) => ({
      unref: vi.fn(),
    }));
    startVideoSweep({ run: vi.fn(async () => 0), setIntervalFn, log: log() });
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(setIntervalFn).toHaveBeenCalledWith(
      expect.any(Function),
      VIDEO_SWEEP_INTERVAL_MS,
    );
  });

  /**
   * The boot pass is owned by `index.ts`, because it has an ordering
   * requirement this timer does not: it must follow the reconcile. Running one
   * here as well would fire a pass before that ordering is established.
   */
  it("does not run a pass of its own on the way in", () => {
    const run = vi.fn(async () => 0);
    startVideoSweep({
      run,
      setIntervalFn: vi.fn(() => ({ unref: vi.fn() })),
      log: log(),
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("unrefs the timer, so a pending tick cannot hold the process open", () => {
    const unref = vi.fn();
    startVideoSweep({
      run: vi.fn(async () => 0),
      setIntervalFn: vi.fn(() => ({ unref })),
      log: log(),
    });
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it("skips a tick while the previous one is still going", async () => {
    let release!: (n: number) => void;
    const run = vi.fn(
      () => new Promise<number>((resolve) => (release = resolve)),
    );
    let tick!: () => void;
    const l = log();
    startVideoSweep({
      run,
      setIntervalFn: vi.fn((fn) => {
        tick = fn as () => void;
        return { unref: vi.fn() };
      }),
      log: l,
    });
    tick();
    tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(l.warn).toHaveBeenCalledWith(
      {},
      expect.stringContaining("skipping a tick"),
    );
    release(0);
    // A real turn of the loop, not two microtask hops: the latch clears in a
    // `finally` behind `.then`, so the microtask count is an implementation
    // detail this test should not encode.
    await new Promise((r) => setTimeout(r, 0));
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps ticking after a pass throws", async () => {
    const run = vi
      .fn<() => Promise<number>>()
      .mockRejectedValueOnce(new Error("disk gone"))
      .mockResolvedValueOnce(3);
    let tick!: () => void;
    const l = log();
    startVideoSweep({
      run,
      setIntervalFn: vi.fn((fn) => {
        tick = fn as () => void;
        return { unref: vi.fn() };
      }),
      log: l,
    });
    tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(l.error).toHaveBeenCalled();
    // The latch has to clear on the failure path too, or one bad pass silences
    // the reclaimer for the life of the process.
    tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(run).toHaveBeenCalledTimes(2);
    expect(l.warn).toHaveBeenCalledWith(
      { removed: 3 },
      expect.stringContaining("removed orphaned"),
    );
  });

  it("says nothing on a pass that removed nothing", async () => {
    const l = log();
    let tick!: () => void;
    startVideoSweep({
      run: vi.fn(async () => 0),
      setIntervalFn: vi.fn((fn) => {
        tick = fn as () => void;
        return { unref: vi.fn() };
      }),
      log: l,
    });
    tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(l.warn).not.toHaveBeenCalled();
    expect(l.error).not.toHaveBeenCalled();
  });

  /**
   * THE CEILING THE KEEP DECISION RESTS ON. `job-runner.ts` now keeps a
   * walkthrough on every terminal failure, and the argument for that is
   * entirely that the cost is bounded. Computed from both constants rather
   * than restated, so it moves if either does.
   */
  it("bounds a kept walkthrough by the interval plus the grace", () => {
    // The `toBe(interval + grace)` line that was here restated the constant's
    // own definition and could not fail for any change to either input. What
    // carries this test is the absolute bound below, which does kill a raised
    // interval.
    //
    // Hours, not days. The number that matters to a 10GB disk holding files of
    // up to 500MB is the order of magnitude, so that is what is pinned.
    expect(KEPT_VIDEO_CEILING_MS).toBeLessThanOrEqual(4 * 60 * 60 * 1000);
  });
});
