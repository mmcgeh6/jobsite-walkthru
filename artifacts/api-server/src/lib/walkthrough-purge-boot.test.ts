import { describe, expect, it, vi } from "vitest";
import { reportPass, startWalkthroughPurge } from "./walkthrough-purge-boot";
import { PURGE_INTERVAL_MS, type PurgeResult } from "./walkthrough-purge";

function result(over: Partial<PurgeResult> = {}): PurgeResult {
  return {
    armed: true,
    deleted: [],
    alreadyGone: [],
    wouldDelete: [],
    unfenced: 0,
    rowFailures: [],
    folderMismatch: false,
    stoppedEarly: false,
    lostMarks: 0,
    ...over,
  };
}

function fakeTimer() {
  const calls: { fn: () => void; ms: number }[] = [];
  const unref = vi.fn();
  const setIntervalFn = ((fn: () => void, ms: number) => {
    calls.push({ fn, ms });
    return { unref } as unknown as NodeJS.Timeout;
  }) as unknown as typeof setInterval;
  return { calls, unref, setIntervalFn };
}

function spyLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** Every message a call carries, so a test can ask what was SAID. */
function messages(fn: ReturnType<typeof vi.fn>): string[] {
  return fn.mock.calls.map((call) => String(call[1]));
}

describe("startWalkthroughPurge", () => {
  /**
   * NO PASS AT BOOT, and this is the one place it deliberately differs from
   * `startOrphanSweep`, which runs one immediately. A deploy-heavy afternoon
   * would otherwise run this against the client's account several times an
   * hour, for a population that changes once a year.
   */
  it("schedules a pass without running one", () => {
    const timer = fakeTimer();
    const run = vi.fn(async () => result());
    startWalkthroughPurge({ run, setIntervalFn: timer.setIntervalFn });

    expect(run).not.toHaveBeenCalled();
    expect(timer.calls).toHaveLength(1);
    expect(timer.calls[0]!.ms).toBe(PURGE_INTERVAL_MS);
  });

  // So a pending tick cannot hold a shutdown open.
  it("unrefs the timer", () => {
    const timer = fakeTimer();
    startWalkthroughPurge({
      run: async () => result(),
      setIntervalFn: timer.setIntervalFn,
    });
    expect(timer.unref).toHaveBeenCalled();
  });

  /**
   * Two overlapping passes would be two deleters working from two different
   * views of the same table. The latch is asserted by holding the first pass
   * open, not by counting calls after both settled, which would pass even with
   * no latch at all.
   */
  it("skips a tick while a pass is still running", async () => {
    const timer = fakeTimer();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(async () => {
      await held;
      return result();
    });
    const log = spyLog();
    startWalkthroughPurge({ run, setIntervalFn: timer.setIntervalFn, log });

    const tick = timer.calls[0]!.fn;
    tick();
    tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(messages(log.warn).join(" ")).toContain("skipping a tick");

    release();
    // The latch clears in a `finally` at the end of a then/catch chain, so it
    // takes more than a couple of microtask turns. Yielding to the macrotask
    // queue drains all of them.
    await new Promise((resolve) => setImmediate(resolve));

    // And the latch clears, so the NEXT tick runs. A latch that never released
    // would stop retention for the life of the process and pass the assertion
    // above.
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  /**
   * The pass returns its outcomes and does not swallow, so anything reaching
   * the catch is a fault rather than an outcome. It has to be loud: a silently
   * caught bug looks exactly like a healthy quiet pass.
   */
  it("logs a rejected pass as an error and clears the latch", async () => {
    const timer = fakeTimer();
    const run = vi
      .fn<() => Promise<PurgeResult>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(result());
    const log = spyLog();
    startWalkthroughPurge({ run, setIntervalFn: timer.setIntervalFn, log });

    const tick = timer.calls[0]!.fn;
    tick();
    await new Promise((resolve) => setImmediate(resolve));

    expect(log.error).toHaveBeenCalled();
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("reportPass", () => {
  /**
   * ONE LINE PER THING THAT CAN BE TRUE. A pass that refused a row and removed
   * nothing must not be reportable as "removed archived walkthroughs"; each of
   * these asserts what was NOT said as well as what was.
   */
  it("says nothing at all about a pass that found nothing", () => {
    const log = spyLog();
    reportPass(log, result());
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("names the paths a disarmed pass would have taken", () => {
    const log = spyLog();
    reportPass(
      log,
      result({ armed: false, wouldDelete: ["/a.mov", "/b.mov"] }),
    );
    const said = messages(log.warn).join(" ");
    expect(said).toContain("WALKTHROUGH_PURGE_DELETE=true");
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      wouldDelete: ["/a.mov", "/b.mov"],
      wouldDeleteTotal: 2,
    });
    // It did not remove anything, so it must not say it did.
    expect(said).not.toContain("removed archived walkthroughs past");
  });

  // Twenty paths is what a person reads; a log pipeline does not want two
  // hundred. The TOTAL is still reported, so the cap never hides the scale.
  it("caps the named paths but not the count", () => {
    const log = spyLog();
    const many = Array.from({ length: 25 }, (_, i) => `/clip-${i}.mov`);
    reportPass(log, result({ armed: false, wouldDelete: many }));
    const fields = log.warn.mock.calls[0]![0] as {
      wouldDelete: string[];
      wouldDeleteTotal: number;
    };
    expect(fields.wouldDelete).toHaveLength(20);
    expect(fields.wouldDeleteTotal).toBe(25);
  });

  /**
   * The alarm for the folder having moved. It is an ERROR rather than a warning
   * because it does not mean "one row was odd", it means retention has stopped
   * running entirely and will stay stopped until somebody acts.
   */
  it("reports a folder mismatch as retention having stopped", () => {
    const log = spyLog();
    reportPass(log, result({ folderMismatch: true }));
    expect(messages(log.error).join(" ")).toContain("retention is not running");
  });

  it("reports rows nothing can ever purge", () => {
    const log = spyLog();
    reportPass(log, result({ unfenced: 3 }));
    const said = messages(log.warn).join(" ");
    expect(said).toContain("by hand");
    expect(log.warn.mock.calls[0]![0]).toMatchObject({ unfenced: 3 });
  });

  it("reports rows Dropbox refused, and says the pass continued", () => {
    const log = spyLog();
    reportPass(log, result({ rowFailures: ["/a.mov"] }));
    expect(messages(log.warn).join(" ")).toContain(
      "the rest of the pass continued",
    );
  });

  it("counts both kinds of removal in one line", () => {
    const log = spyLog();
    reportPass(
      log,
      result({ deleted: ["/a.mov", "/b.mov"], alreadyGone: ["/c.mov"] }),
    );
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      deleted: 2,
      alreadyGone: 1,
    });
  });

  it("reports a delete whose row had moved as an error", () => {
    const log = spyLog();
    reportPass(log, result({ deleted: ["/a.mov"], lostMarks: 1 }));
    expect(messages(log.error).join(" ")).toContain(
      "nothing records those deletions",
    );
  });

  it("says a pass ended early on its own line", () => {
    const log = spyLog();
    reportPass(log, result({ stoppedEarly: true, deleted: ["/a.mov"] }));
    expect(messages(log.warn).join(" ")).toContain("ended early");
  });

  /**
   * The combination the one-line-per-fact rule exists for: a pass that refused
   * a row and removed nothing else. Both facts must appear, and the removal
   * line must not.
   */
  it("keeps a refusal and a removal from being reported as each other", () => {
    const log = spyLog();
    reportPass(log, result({ rowFailures: ["/a.mov"], unfenced: 2 }));
    const said = messages(log.warn).join(" ");
    expect(said).toContain("Dropbox refused");
    expect(said).toContain("by hand");
    expect(said).not.toContain("removed archived walkthroughs past");
  });
});
