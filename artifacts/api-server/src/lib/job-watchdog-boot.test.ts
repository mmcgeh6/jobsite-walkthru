import { describe, it, expect, vi, beforeEach } from "vitest";

// What this file protects: whether an abandoned report job is ever picked up
// without waiting for a deploy. `index.ts` is reached by nothing under
// `pnpm test`, which is why the decision lives in a module rather than in a
// block there, and why every branch below is one a test can take.

const captureJobError = vi.hoisted(() => vi.fn());
vi.mock("./observability", () => ({ captureJobError }));

// PARTIALLY mocked, keeping the real constants. The two functions the watchdog
// falls back on are replaced so the `??` defaults can be observed; everything
// else, including `HEARTBEAT_INTERVAL_MS` and `HEARTBEAT_STALE_AFTER_MS`, comes
// from the real module, because the interval assertions below compare against
// them and a mocked constant would make those agree with themselves.
const reconcileSpy = vi.hoisted(() => vi.fn());
const kickSpy = vi.hoisted(() => vi.fn());
vi.mock("./job-runner", async () => {
  const actual =
    await vi.importActual<typeof import("./job-runner")>("./job-runner");
  return {
    ...actual,
    reconcileInterruptedJobs: reconcileSpy,
    kickJobRunner: kickSpy,
  };
});

const {
  startJobWatchdog,
  WATCHDOG_INTERVAL_MS,
  WATCHDOG_PASS_DEADLINE_MS,
  WATCHDOG_MAX_CONCURRENT_PASSES,
} = await import("./job-watchdog-boot");
const { HEARTBEAT_INTERVAL_MS, HEARTBEAT_STALE_AFTER_MS } =
  await import("./job-runner");

interface ArmedTimer {
  fn: () => void;
  ms: number;
  unrefed: boolean;
}

function harness() {
  const armed: ArmedTimer[] = [];
  const deadlines: ArmedTimer[] = [];
  const log = { warn: vi.fn(), error: vi.fn() };
  const kick = vi.fn();
  const setIntervalFn = ((fn: () => void, ms?: number) => {
    const t: ArmedTimer = { fn, ms: ms ?? -1, unrefed: false };
    armed.push(t);
    return {
      unref() {
        t.unrefed = true;
        return this;
      },
    };
  }) as unknown as typeof setInterval;
  const setTimeoutFn = ((fn: () => void, ms?: number) => {
    const t: ArmedTimer = { fn, ms: ms ?? -1, unrefed: false };
    deadlines.push(t);
    return {
      unref() {
        t.unrefed = true;
        return this;
      },
    };
  }) as unknown as typeof setTimeout;
  return { armed, deadlines, log, kick, setIntervalFn, setTimeoutFn };
}

const nothing = { recovered: 0, requeued: 0, failed: 0 };
const settle = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  captureJobError.mockReset();
  reconcileSpy.mockReset();
  reconcileSpy.mockResolvedValue(nothing);
  kickSpy.mockReset();
});

describe("starting the report job watchdog", () => {
  it("arms one timer, unref'd, at the heartbeat's own period", () => {
    const h = harness();
    const reconcile = vi.fn().mockResolvedValue(nothing);

    startJobWatchdog({ ...h, reconcile });

    expect(h.armed).toHaveLength(1);
    expect(h.armed[0].ms).toBe(WATCHDOG_INTERVAL_MS);
    // Derived from the beat rather than chosen separately, so the delay
    // between a row going stale and being reclaimed is bounded by one beat
    // and there is no second number to keep in step with the first.
    expect(WATCHDOG_INTERVAL_MS).toBe(HEARTBEAT_INTERVAL_MS);
    // And the pass deadline is the staleness window: a pass running longer
    // than the window it decides on has already decided on expired facts.
    expect(WATCHDOG_PASS_DEADLINE_MS).toBe(HEARTBEAT_STALE_AFTER_MS);
    // A pending pass must never hold a shutdown open, the same as every other
    // timer this service starts.
    expect(h.armed[0].unrefed).toBe(true);
  });

  it("does not run a pass immediately", () => {
    const h = harness();
    const reconcile = vi.fn().mockResolvedValue(nothing);

    startJobWatchdog({ ...h, reconcile });

    // The one place this deliberately differs from the strip sweep, which
    // sweeps once at boot because a service restarting more often than its
    // interval would otherwise never sweep at all. Here `index.ts` already
    // awaits a reconcile at boot and kicks the runner from it, so a pass here
    // as well would be a second concurrent reconcile racing the first over the
    // same rows.
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("reclaims on each tick", async () => {
    const h = harness();
    const reconcile = vi.fn().mockResolvedValue(nothing);
    startJobWatchdog({ ...h, reconcile });

    h.armed[0].fn();
    await settle();
    h.armed[0].fn();
    await settle();

    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it("kicks the runner when it put work back in the queue", async () => {
    const h = harness();
    const reconcile = vi.fn().mockResolvedValue({ ...nothing, requeued: 1 });
    startJobWatchdog({ ...h, reconcile });

    h.armed[0].fn();
    await settle();

    // A requeued row is `queued` with nothing coming to claim it: the drain
    // loop returns as soon as it finds nothing, and an upload is the only
    // other thing that wakes it. Without this the watchdog would move a stuck
    // job from one kind of stuck to another.
    expect(h.kick).toHaveBeenCalledTimes(1);
    expect(h.log.warn).toHaveBeenCalled();
  });

  it("stays quiet, and does not kick, on a pass that found nothing", async () => {
    const h = harness();
    const reconcile = vi.fn().mockResolvedValue(nothing);
    startJobWatchdog({ ...h, reconcile });

    h.armed[0].fn();
    await settle();

    // Four times a minute, for ever. A line per idle pass is how the line that
    // matters gets filtered out, and a kick per idle pass is a claim query
    // every fifteen seconds for a queue that is empty most of the time.
    expect(h.log.warn).not.toHaveBeenCalled();
    expect(h.kick).not.toHaveBeenCalled();
  });

  it("reports a promotion or a failure even though neither needs a kick", async () => {
    const h = harness();
    const reconcile = vi
      .fn()
      .mockResolvedValue({ recovered: 1, requeued: 0, failed: 1 });
    startJobWatchdog({ ...h, reconcile });

    h.armed[0].fn();
    await settle();

    // Both are things that happened to somebody's report, so both are worth a
    // line. Only a requeue needs the runner woken.
    expect(h.log.warn).toHaveBeenCalledTimes(1);
    expect(h.kick).not.toHaveBeenCalled();
  });

  it("skips a tick rather than running two passes at once", async () => {
    const h = harness();
    let release!: () => void;
    const reconcile = vi
      .fn()
      .mockImplementation(
        () => new Promise((r) => (release = () => r(nothing))),
      );
    startJobWatchdog({ ...h, reconcile });

    h.armed[0].fn();
    h.armed[0].fn();
    await settle();

    // A pass is two round trips and a loop over what it found, so on a slow
    // database it can outlive its own interval. Two passes read the same stale
    // rows and both act; the second write matches nothing thanks to the run
    // guard, but the counts would still double and the log would report work
    // that did not happen.
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(h.log.warn).toHaveBeenCalled();

    release();
    await settle();
    h.armed[0].fn();
    await settle();
    // And the flag is released, so a slow pass does not disarm the watchdog
    // for the life of the process.
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it("survives a pass that rejects, and reports it", async () => {
    const h = harness();
    const reconcile = vi
      .fn()
      .mockRejectedValueOnce(new Error("database is away"))
      .mockResolvedValue(nothing);
    startJobWatchdog({ ...h, reconcile });

    h.armed[0].fn();
    await settle();

    expect(h.log.error).toHaveBeenCalled();
    // A handled rejection never reaches Sentry's global handlers, and what is
    // at stake is a job nobody will ever recover.
    expect(captureJobError).toHaveBeenCalledWith(
      expect.any(Error),
      "job_watchdog",
    );

    // The next tick still runs. A watchdog that stops at the first database
    // blip stops exactly when something is already wrong.
    h.armed[0].fn();
    await settle();
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
});

describe("a pass that never finishes", () => {
  it("gives the lane back so later ticks still run", async () => {
    const h = harness();
    const reconcile = vi.fn().mockImplementation(() => new Promise(() => {}));
    startJobWatchdog({ ...h, reconcile });

    h.armed[0].fn();
    await settle();
    // Suppressed while it is in flight, which is the flag working.
    h.armed[0].fn();
    await settle();
    expect(reconcile).toHaveBeenCalledTimes(1);

    // The deadline is armed on the pass, at the staleness window, unref'd.
    expect(h.deadlines).toHaveLength(1);
    expect(h.deadlines[0].ms).toBe(WATCHDOG_PASS_DEADLINE_MS);
    expect(h.deadlines[0].unrefed).toBe(true);

    h.deadlines[0].fn();
    await settle();
    // A hung query holds its own connection whatever this file does; what must
    // not happen is the FLAG being held, because then a watchdog whose job is
    // noticing that something stopped stops itself, silently, for the life of
    // the process.
    expect(h.log.error).toHaveBeenCalled();

    h.armed[0].fn();
    await settle();
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it("does not let a late pass clear a later pass's lane", async () => {
    const h = harness();
    let releaseFirst!: () => void;
    const reconcile = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise((r) => (releaseFirst = () => r(nothing))),
      )
      .mockImplementation(() => new Promise(() => {}));
    startJobWatchdog({ ...h, reconcile });

    h.armed[0].fn();
    await settle();
    h.deadlines[0].fn(); // the first pass is abandoned
    await settle();
    h.armed[0].fn(); // a second pass takes the lane
    await settle();
    expect(reconcile).toHaveBeenCalledTimes(2);

    releaseFirst(); // the first pass settles LATE
    await settle();

    // If its `finally` cleared the shared flag, a third tick would run while
    // the second pass is still going, which is the overlap the flag exists to
    // prevent, produced by the mechanism that bounds it.
    h.armed[0].fn();
    await settle();
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
});

describe("the watchdog's production wiring", () => {
  it("resolves its reconcile from the module, not from an injected stub", async () => {
    // The `??` defaults are otherwise never exercised: every other test here
    // injects all of them, so measured, replacing the default with an inline
    // no-op left them all green, which is a watchdog wired to nothing in
    // production with the suite fully clean.
    //
    // It asserts the default RESOLVES rather than executing a real pass. An
    // earlier version fired the real `reconcileInterruptedJobs` and waited a
    // fixed 20ms for it to reject. Two things wrong with that, both raised by
    // review: on any machine where `DATABASE_URL` reaches a real database the
    // test would run the reclaim's UPDATE statements for real, which is silent
    // damage to job rows; and a connect attempt that honours a DNS or connect
    // timeout takes longer than the sleep, so it fails intermittently.
    const h = harness();
    startJobWatchdog({
      setIntervalFn: h.setIntervalFn,
      setTimeoutFn: h.setTimeoutFn,
      log: h.log,
    });

    h.armed[0].fn();
    await vi.waitFor(() => expect(reconcileSpy).toHaveBeenCalledTimes(1));
  });

  it("resolves its kick from the module too", async () => {
    const h = harness();
    reconcileSpy.mockResolvedValueOnce({ ...nothing, requeued: 1 });
    startJobWatchdog({
      setIntervalFn: h.setIntervalFn,
      setTimeoutFn: h.setTimeoutFn,
      log: h.log,
    });

    h.armed[0].fn();
    await vi.waitFor(() => expect(kickSpy).toHaveBeenCalledTimes(1));
  });
});

describe("a database that never answers", () => {
  it("stops adding passes once the cap is reached", async () => {
    // The other half of releasing the lane, and the two are a pair rather than
    // alternatives. Without the release, one hung query stops the watchdog for
    // the life of the process. Without the cap, a hung database collects a new
    // pass every window for ever, each holding connections from a pool of ten
    // that also serves every request on this instance. Two reviewers argued
    // for opposite sides of that; this is what makes both of them right.
    const h = harness();
    const reconcile = vi.fn().mockImplementation(() => new Promise(() => {}));
    startJobWatchdog({ ...h, reconcile });

    // Every tick: take the lane, hang, hit the deadline, free the lane.
    for (let i = 0; i < 6; i++) {
      h.armed[0].fn();
      await settle();
      h.deadlines[i]?.fn();
      await settle();
    }

    expect(reconcile).toHaveBeenCalledTimes(WATCHDOG_MAX_CONCURRENT_PASSES);
    expect(WATCHDOG_MAX_CONCURRENT_PASSES).toBe(2);
    // And it says so, at error level, rather than going quiet: a watchdog that
    // has stopped working is the thing a person most needs to be told.
    expect(h.log.error).toHaveBeenCalledWith(
      expect.objectContaining({ outstanding: WATCHDOG_MAX_CONCURRENT_PASSES }),
      expect.stringContaining("piling up"),
    );
  });

  it("recovers the moment the passes settle", async () => {
    const h = harness();
    const releases: Array<() => void> = [];
    const reconcile = vi
      .fn()
      .mockImplementation(
        () => new Promise((r) => releases.push(() => r(nothing))),
      );
    startJobWatchdog({ ...h, reconcile });

    for (let i = 0; i < 3; i++) {
      h.armed[0].fn();
      await settle();
      h.deadlines[i]?.fn();
      await settle();
    }
    expect(reconcile).toHaveBeenCalledTimes(2);

    // The cap counts what is REALLY outstanding, not what was given up on, so
    // a database that comes back frees the watchdog rather than leaving it
    // capped for ever.
    releases.forEach((r) => r());
    await settle();

    h.armed[0].fn();
    await settle();
    expect(reconcile).toHaveBeenCalledTimes(3);
  });
});
