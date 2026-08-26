import { describe, it, expect, vi, beforeEach } from "vitest";

// What this file protects: whether an abandoned report job is ever picked up
// without waiting for a deploy. `index.ts` is reached by nothing under
// `pnpm test`, which is why the decision lives in a module rather than in a
// block there, and why every branch below is one a test can take.

const captureJobError = vi.hoisted(() => vi.fn());
vi.mock("./observability", () => ({ captureJobError }));

const { startJobWatchdog, WATCHDOG_INTERVAL_MS } =
  await import("./job-watchdog-boot");
const { HEARTBEAT_INTERVAL_MS } = await import("./job-runner");

interface ArmedTimer {
  fn: () => void;
  ms: number;
  unrefed: boolean;
}

function harness() {
  const armed: ArmedTimer[] = [];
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
  return { armed, log, kick, setIntervalFn };
}

const nothing = { recovered: 0, requeued: 0, failed: 0 };
const settle = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  captureJobError.mockReset();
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

describe("the watchdog's production wiring", () => {
  it("reclaims through the real reconcile when nothing is injected", async () => {
    // Every other test in this file injects all four dependencies, so the `??`
    // defaults never run: measured, replacing the default reconcile with an
    // inline no-op left all eight green. That is a watchdog wired to nothing
    // in production with the suite fully clean, which is the shape this
    // repository has been caught by before.
    const armed: ArmedTimer[] = [];
    const setIntervalFn = ((fn: () => void, ms?: number) => {
      armed.push({ fn, ms: ms ?? -1, unrefed: false });
      return { unref: () => undefined };
    }) as unknown as typeof setInterval;

    startJobWatchdog({ setIntervalFn });

    expect(armed).toHaveLength(1);
    // Firing it reaches the real `reconcileInterruptedJobs`, which reaches the
    // real `db`. There is no database here, so the call rejects; the assertion
    // is that it was ATTEMPTED, which is the wiring. A default that pointed at
    // nothing would resolve quietly instead.
    let threw = false;
    const original = console.error;
    console.error = () => undefined;
    try {
      armed[0].fn();
      await new Promise((r) => setTimeout(r, 20));
      threw = captureJobError.mock.calls.length > 0;
    } finally {
      console.error = original;
    }
    expect(threw).toBe(true);
    expect(captureJobError).toHaveBeenCalledWith(
      expect.any(Error),
      "job_watchdog",
    );
  });
});
