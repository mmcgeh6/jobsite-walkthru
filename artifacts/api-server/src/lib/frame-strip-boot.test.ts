import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import path from "path";
import { startStripSweep } from "./frame-strip-boot";
import { STRIP_SWEEP_INTERVAL_MS } from "./frame-strip-retention";

vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const EMPTY = { removedStrips: [], removedWorkdirs: [], refused: [] };

/** A pass that did nothing because a report was being generated. */
const SKIPPED = { ...EMPTY, skippedForGeneration: true };

function fakeTimer() {
  const unref = vi.fn();
  // Typed as what index.ts passes, so the recorded arguments have real types
  // rather than the empty tuple an argumentless vi.fn() infers.
  const spy = vi.fn((_cb: () => void, _ms?: number) => ({ unref }));
  return {
    spy,
    unref,
    // Cast at the boundary only. Keeping the spy typed is what lets the
    // assertions below read `.mock` without fighting Node's setInterval
    // overloads.
    setIntervalFn: spy as unknown as typeof setInterval,
  };
}

describe("starting the sweep", () => {
  // Without the immediate run, a service that restarts more often than the
  // interval never sweeps at all: every restart clears the timer before it has
  // fired once. That is the boot-hook failure inverted, and it is silent.
  it("runs once immediately", async () => {
    const run = vi.fn().mockResolvedValue(EMPTY);
    const { setIntervalFn } = fakeTimer();
    startStripSweep({ run, setIntervalFn });
    expect(run).toHaveBeenCalledTimes(1);
  });

  // And without the interval, retention means "the horizon, or until the next
  // deploy, whichever is longer", which is the boot-hook failure itself.
  it("schedules the repeat on the retention interval", () => {
    const run = vi.fn().mockResolvedValue(EMPTY);
    const { setIntervalFn, spy } = fakeTimer();
    startStripSweep({ run, setIntervalFn });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toBe(STRIP_SWEEP_INTERVAL_MS);
  });

  it("fires again when the interval elapses", async () => {
    const run = vi.fn().mockResolvedValue(EMPTY);
    const { setIntervalFn, spy } = fakeTimer();
    startStripSweep({ run, setIntervalFn });
    const tick = spy.mock.calls[0][0] as () => void;
    // Awaited between ticks, because a pass in flight now refuses the next one.
    // Ticking twice synchronously used to report three runs; that was the
    // overlapping-pass behaviour this suite now refuses on purpose.
    await new Promise((r) => setImmediate(r));
    tick();
    await new Promise((r) => setImmediate(r));
    tick();
    expect(run).toHaveBeenCalledTimes(3);
  });

  // A timer that keeps the event loop alive turns every deploy into a wait for
  // Render to give up on the old container.
  it("unrefs the timer", () => {
    const run = vi.fn().mockResolvedValue(EMPTY);
    const { setIntervalFn, unref } = fakeTimer();
    startStripSweep({ run, setIntervalFn });
    expect(unref).toHaveBeenCalledTimes(1);
  });

  // The only symptom of a silently failing sweep is a service that stops
  // working in a fortnight for no visible reason.
  it("logs a failure rather than rejecting", async () => {
    const error = vi.fn();
    const run = vi.fn().mockRejectedValue(new Error("no disk"));
    const { setIntervalFn } = fakeTimer();
    expect(() =>
      startStripSweep({
        run,
        setIntervalFn,
        log: { warn: vi.fn(), error },
      }),
    ).not.toThrow();
    await new Promise((r) => setImmediate(r));
    expect(error).toHaveBeenCalledTimes(1);
  });

  // Said out loud. A pass that reclaims nothing for hours because reports keep
  // arriving is correct, and silence about it reads as a sweep that stopped.
  it("says so when it skipped because a report was generating", async () => {
    const warn = vi.fn();
    const run = vi.fn().mockResolvedValue(SKIPPED);
    const { setIntervalFn } = fakeTimer();
    startStripSweep({ run, setIntervalFn, log: { warn, error: vi.fn() } });
    await new Promise((r) => setImmediate(r));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][1])).toContain("being generated");
  });

  it("says nothing when a clean pass removed nothing", async () => {
    const warn = vi.fn();
    const run = vi.fn().mockResolvedValue(EMPTY);
    const { setIntervalFn } = fakeTimer();
    startStripSweep({ run, setIntervalFn, log: { warn, error: vi.fn() } });
    await new Promise((r) => setImmediate(r));
    expect(warn).not.toHaveBeenCalled();
  });

  // Each half of the condition, isolated. The single mixed fixture below has
  // both a removal and a refusal, so either clause can be deleted and it still
  // warns: a pass that only refuses would then say nothing at all.
  it("warns on a pass that only refused", async () => {
    const warn = vi.fn();
    const run = vi.fn().mockResolvedValue({
      removedStrips: [],
      removedWorkdirs: [],
      refused: [{ path: "/b", reason: "relocated" }],
    });
    const { setIntervalFn } = fakeTimer();
    startStripSweep({ run, setIntervalFn, log: { warn, error: vi.fn() } });
    await new Promise((r) => setImmediate(r));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns on a pass that only removed a working directory", async () => {
    const warn = vi.fn();
    const run = vi.fn().mockResolvedValue({
      removedStrips: [],
      removedWorkdirs: ["/w"],
      refused: [],
    });
    const { setIntervalFn } = fakeTimer();
    startStripSweep({ run, setIntervalFn, log: { warn, error: vi.fn() } });
    await new Promise((r) => setImmediate(r));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // Each element of `refused` carries a full absolute path and the list is
  // unbounded, so an accumulating tree emits every one of them every hour.
  it("caps the refusals it prints, and says how many there were", async () => {
    const warn = vi.fn();
    const run = vi.fn().mockResolvedValue({
      removedStrips: [],
      removedWorkdirs: [],
      refused: Array.from({ length: 50 }, (_, i) => ({
        path: `/x/${i}`,
        reason: "relocated" as const,
      })),
    });
    const { setIntervalFn } = fakeTimer();
    startStripSweep({ run, setIntervalFn, log: { warn, error: vi.fn() } });
    await new Promise((r) => setImmediate(r));
    const payload = warn.mock.calls[0][0] as {
      refused: unknown[];
      refusedTotal: number;
    };
    expect(payload.refused.length).toBeLessThanOrEqual(20);
    expect(payload.refusedTotal).toBe(50);
  });

  it("reports what it removed, and what it refused", async () => {
    const warn = vi.fn();
    const run = vi.fn().mockResolvedValue({
      removedStrips: ["/a"],
      removedWorkdirs: [],
      refused: [{ path: "/b", reason: "relocated" }],
    });
    const { setIntervalFn } = fakeTimer();
    startStripSweep({ run, setIntervalFn, log: { warn, error: vi.fn() } });
    await new Promise((r) => setImmediate(r));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({
      removedStrips: 1,
      refused: [{ path: "/b", reason: "relocated" }],
    });
  });
});

/**
 * THE ORDER OF THE TWO SIDE EFFECTS, which is the whole P1 fix.
 *
 * A tombstone written BEFORE the filesystem is a claim the filesystem may
 * refuse: removals are individually swallowed so one bad directory cannot
 * abandon the rest, so a persistent EACCES would leave every byte on disk with
 * the database certain it had been freed and nothing warning. The row is
 * therefore stamped after the pass, for the directories it actually removed.
 *
 * A source scan, because `runStripSweep` composes two real database calls and
 * mocking both to observe their order would be a test of the mocks.
 */
describe("the reclamation records only what it removed, afterwards", () => {
  const source = fs.readFileSync(
    path.join(import.meta.dirname, "frame-strip-boot.ts"),
    "utf8",
  );

  it("marks rows after the sweep, not before", () => {
    const sweep = source.indexOf("await sweepStripDirectories(");
    const mark = source.indexOf("await markReclaimed(");
    expect(sweep).toBeGreaterThan(-1);
    expect(mark).toBeGreaterThan(-1);
    expect(sweep).toBeLessThan(mark);
  });

  it("marks exactly the directories the sweep removed", () => {
    expect(source).toContain("markReclaimed(result.removedStrips");
  });

  // The read half must stay a read. This is the assertion that goes red if
  // somebody moves the update back into it for tidiness.
  it("does not write from the function that decides what is live", () => {
    const from = source.indexOf("export async function liveStripDirs");
    const to = source.indexOf("export async function markReclaimed");
    // Both markers, and in order, BEFORE the slice. A rename of either makes
    // indexOf return -1, `slice` then returns the tail or an empty string, and
    // the two absence assertions below pass against nothing at all. That is the
    // shape of guard this repository has already had to fix twice.
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const fn = source.slice(from, to);
    expect(fn.length).toBeGreaterThan(100);
    expect(fn).not.toContain(".update(");
    expect(fn).not.toContain(".delete(");
  });

  // One pass at a time. An hourly interval over a network-mounted tree can be
  // outrun, and two passes racing each other remove directories the other is
  // already removing while the tombstones describe a set that no longer matches.
  it("refuses a second pass while one is still running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate;
        return EMPTY;
      })
      .mockResolvedValue(EMPTY);
    const { setIntervalFn, spy } = fakeTimer();
    startStripSweep({
      run,
      setIntervalFn,
      log: { warn: vi.fn(), error: vi.fn() },
    });
    const tick = spy.mock.calls[0][0] as () => void;
    tick();
    tick();
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await new Promise((r) => setImmediate(r));
    // And it resumes afterwards, rather than wedging for the life of the process.
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  // The flag is cleared on the FAILURE path too. Left set, one rejection stops
  // reclamation for the life of the process and the disk fills a fortnight later
  // with nothing pointing at the cause.
  it("resumes after a pass that failed", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("no disk"))
      .mockResolvedValue(EMPTY);
    const { setIntervalFn, spy } = fakeTimer();
    startStripSweep({
      run,
      setIntervalFn,
      log: { warn: vi.fn(), error: vi.fn() },
    });
    await new Promise((r) => setImmediate(r));
    const tick = spy.mock.calls[0][0] as () => void;
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });
});

/**
 * THE WIRING, which nothing else in this repository can see.
 *
 * `index.ts` is covered by no test at all, and it says so in its own comments.
 * Every assertion above passes with the call deleted from the entry point, and
 * the feature then reclaims nothing for ever with a full suite of green tests
 * describing a timer nobody starts. This repo has recorded that exact shape
 * twice: a CI step disarmed by a rename, and a gate whose wiring was never
 * pinned.
 *
 * A source scan rather than importing `index.ts`, which would listen on a port
 * and open a database pool.
 */
describe("the entry point actually starts it", () => {
  const source = fs.readFileSync(
    path.join(import.meta.dirname, "..", "index.ts"),
    "utf8",
  );

  it("calls it", () => {
    expect(source).toMatch(/^\s*startStripSweep\(\);/m);
  });

  it("imports it from this module", () => {
    expect(source).toMatch(
      /import \{ startStripSweep \} from "\.\/lib\/frame-strip-boot";/,
    );
  });

  // NOT INSIDE THE RECONCILE CHAIN. That chain opens with a database call, and a
  // blip there rejects it, skipping everything downstream. Reclamation that only
  // runs when the database was healthy at boot stops exactly when something is
  // already wrong. Asserted by position, because "it is called somewhere" is
  // true of the broken arrangement too.
  it("starts it before the reconcile chain, not inside it", () => {
    const call = source.search(/^\s*startStripSweep\(\);/m);
    const reconcile = source.indexOf("void reconcileInterruptedJobs()");
    expect(call).toBeGreaterThan(-1);
    expect(reconcile).toBeGreaterThan(-1);
    expect(call).toBeLessThan(reconcile);
  });
});
