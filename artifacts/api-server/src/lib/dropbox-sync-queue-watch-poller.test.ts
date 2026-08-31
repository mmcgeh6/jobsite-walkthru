import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The queue watchdog AS THE POLLER RUNS IT.
 *
 * Separate from `dropbox-sync-runner.test.ts` because it mocks
 * `./observability`, and that file has 131 tests that run `captureJobError`
 * for real (harmlessly: Sentry is uninitialized, so it no-ops). Mocking it
 * there would change what all of them exercise.
 *
 * EVERY ASSERTION KEYS ON THE EXACT `jobType`, and that is the whole reason
 * this file is written the way it is. The scenario the watchdog is for, a held
 * sweeper, is ALSO the scenario the existing stall detector fires in. So
 * `expect(captureJobError).toHaveBeenCalled()` passes with every line of the
 * watchdog deleted, and an assertion on `logger.error` having been called
 * passes too. Both were the obvious way to write this and both measure the
 * detector next door.
 */

const captureJobError = vi.fn();
vi.mock("./observability", () => ({
  captureJobError: (...args: unknown[]) => captureJobError(...args),
}));

const {
  startDropboxSyncPoller,
  QUEUE_CHECK_EVERY_INTERVALS,
  QUEUE_STALL_CHECKS,
  QUEUE_CHECK_FAILURES_BEFORE_ALARM,
} = await import("./dropbox-sync-runner");
const { logger } = await import("./logger");
import type { DropboxSyncDeps, SyncTickResult } from "./dropbox-sync-runner";
import type {
  DropboxSyncStore,
  QueueHealthReading,
} from "./dropbox-sync-store";

// NOT 5. Nine tests here run on a real `setInterval`, and this repo has already
// recorded a different test timing out on each run of the root `pnpm run test`
// in whichever package lost the CPU race. A 5ms interval coalescing to ~15ms
// leaves too few fires inside the windows below, turning a WORKING watchdog
// red. Every window is derived from this so raising it stays consistent.
const INTERVAL_MS = 20;
/** One full run of readings that concludes "stalled", plus slack for the loop. */
const WINDOW_MS =
  INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * (QUEUE_STALL_CHECKS + 1) + 60;

const NOW = new Date("2026-08-29T12:00:00.000Z");
const RENDERED_PDF_PATH = "/var/data/pdfs/report-7.pdf";

function healthy(): QueueHealthReading {
  return {
    headReportId: null,
    headBehindSince: null,
    headSyncedAt: null,
    oldestReportId: null,
    oldestSyncedAt: null,
    behindCount: 0,
    serviceableCount: 0,
    undeliverableCount: 0,
    now: NOW,
  };
}

function stalled(): QueueHealthReading {
  return { ...healthy(), headReportId: 7, serviceableCount: 1 };
}

function makeDeps(options: {
  readQueueHealth?: () => Promise<QueueHealthReading>;
  /** Held: the tick never settles, which is one way the queue stops draining. */
  holdTick?: Promise<void>;
}): { deps: DropboxSyncDeps; reads: () => number } {
  let reads = 0;
  const store = {
    markReportsBehind: vi.fn(async () => {
      if (options.holdTick) await options.holdTick;
      return 0;
    }),
    listCandidates: vi.fn(async () => ({ candidates: [], now: NOW })),
    readQueueHealth: vi.fn(async () => {
      reads += 1;
      return options.readQueueHealth
        ? await options.readQueueHealth()
        : healthy();
    }),
    claim: vi.fn(async () => true),
    readStoredPdfRender: vi.fn(async () => null),
    recordDropboxPath: vi.fn(async () => {}),
    recordSuccess: vi.fn(async () => true),
    recordAbandonedDelivery: vi.fn(async () => {}),
    recordNothingToSend: vi.fn(async () => {}),
    recordRendererDecline: vi.fn(async () => {}),
    recordActiveRenderer: vi.fn(async () => {}),
    recordPermanentFailure: vi.fn(async () => {}),
    deadLetter: vi.fn(async () => {}),
    recordTransientFailure: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    clearDeepTransientBackoff: vi.fn(async () => 0),
  } satisfies Record<keyof DropboxSyncStore, ReturnType<typeof vi.fn>> &
    DropboxSyncStore;

  // ANNOTATED, NEVER CAST. `as unknown as DropboxSyncDeps` throws away the
  // checking of every port beside the store, so a port added to or changed on
  // that interface would not fail this file and these tests would go on running
  // against a fake that no longer models the seam. The sibling harness in
  // `dropbox-sync-runner.test.ts` bans the same cast in its own docblock, having
  // shipped exactly that: a method added to the store interface left every test
  // green while the call site hit `undefined`. Reintroducing it here was caught
  // by review.
  const deps: DropboxSyncDeps = {
    store,
    uploader: {
      ensureFolder: vi.fn(async () => {}),
      uploadPdf: vi.fn(async () => {}),
    },
    ensureFreshPdf: vi.fn(async () => RENDERED_PDF_PATH),
    pdfSizeBytes: vi.fn(async () => 1_000),
    config: {
      rootFolder: "TME",
      syncEpoch: new Date("2026-01-01T00:00:00.000Z"),
    },
  };

  return { reads: () => reads, deps };
}

const jobTypes = () => captureJobError.mock.calls.map((c) => c[1] as string);
const countOf = (jobType: string) =>
  jobTypes().filter((t) => t === jobType).length;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => captureJobError.mockClear());
afterEach(() => vi.restoreAllMocks());

describe("the watchdog runs even while the sweeper is wedged", () => {
  it("raises its own alarm on a stalled queue, and the stall detector raises its own", async () => {
    // Held tick: `markReportsBehind` never settles, so `ticking` stays true and
    // the tick body never runs again. A watchdog placed inside that guard would
    // be silent for exactly this incident.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps } = makeDeps({
      holdTick: held,
      readQueueHealth: async () => stalled(),
    });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    await wait(WINDOW_MS);
    stop();
    release();

    expect(countOf("dropbox_queue_not_draining")).toBe(1);
    // The instrument is live: the pre-existing detector fired in the same run.
    // Without this line the assertion above cannot tell "the watchdog worked"
    // from "nothing ran at all".
    expect(countOf("dropbox_stall")).toBeGreaterThan(0);
  });

  it("CONTROL: the same held sweeper with a healthy queue raises the stall and NOT the watchdog", async () => {
    // This is the test that makes the one above mean something. Same scenario,
    // same held tick, same duration; only the queue reading differs. A bare
    // `toHaveBeenCalled()` assertion passes here too, which is why every count
    // in this file is filtered by job type.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps } = makeDeps({ holdTick: held });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    await wait(WINDOW_MS);
    stop();
    release();

    expect(countOf("dropbox_queue_not_draining")).toBe(0);
    expect(countOf("dropbox_stall")).toBeGreaterThan(0);
  });
});

describe("what the read is asked", () => {
  it("passes the configured epoch, not a fresh Date", () => {
    // Unasserted, the read still compiles with `new Date(0)` in place of the
    // epoch and every test here stays green. In production that widens the
    // population to every report ever written: the oldest pre-launch report
    // becomes a permanent head and the alarm never stops. The gate has a
    // fixture for the same clause for the same reason.
    const { deps } = makeDeps({});

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    return wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS + 60).then(() => {
      stop();
      expect(deps.store.readQueueHealth).toHaveBeenCalledWith(
        deps.config.syncEpoch,
      );
    });
  });
});

describe("cadence", () => {
  it("reads on its own interval, not on every fire", async () => {
    const { deps, reads } = makeDeps({});

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    await wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * 2 + 40);
    stop();

    // Deliberately a bound rather than an equality: the event loop decides how
    // many times a 5ms interval actually fires. What must hold is that it is
    // far below the fire count, or the constant is doing nothing.
    expect(reads()).toBeGreaterThanOrEqual(1);
    expect(reads()).toBeLessThan(QUEUE_CHECK_EVERY_INTERVALS);
  });
});

describe("at most one read in flight", () => {
  it("does not start a second read while a slow one is still running", async () => {
    // The cadence test cannot see this: with a fast read, the guard and no
    // guard behave identically, because the interval counter alone spaces them.
    // It only matters when a read outlives its own cadence, which is exactly
    // when starting another would pile onto the pool the sweeper needs.
    //
    // The deadline is set ABOVE the window here on purpose, so this measures
    // the in-flight guard and nothing else. The test below measures what
    // happens when the deadline is reached.
    let started = 0;
    let release: (value: QueueHealthReading) => void = () => {};
    const pending = new Promise<QueueHealthReading>((resolve) => {
      release = resolve;
    });
    const { deps } = makeDeps({
      readQueueHealth: () => {
        started += 1;
        return pending;
      },
    });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS, 60_000);
    // Long enough for several cadences to come round while the first read hangs.
    await wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * 4 + 60);
    stop();
    release(healthy());

    expect(started).toBe(1);
  });

  it("a read that NEVER settles becomes a counted failure, not silence", async () => {
    // The defect this replaces, and the first version of the test above
    // encoded it as correct behaviour: the in-flight flag clears when the
    // promise settles and the failure counter moves only on rejection, so a
    // read that never settles produced neither. Every later interval took the
    // in-flight branch and returned, for the life of the process, silently.
    //
    // Reachable rather than theoretical: `connectionTimeoutMillis` is unset on
    // the pool, so waiting for a free connection is unbounded, and the moment
    // it matters is a stalled tick holding connections. Raised by two reviewers
    // independently.
    let started = 0;
    const { deps } = makeDeps({
      readQueueHealth: () => {
        started += 1;
        // Never settles. No resolve, no reject.
        return new Promise<QueueHealthReading>(() => {});
      },
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS, INTERVAL_MS * 2);
    await wait(
      INTERVAL_MS *
        QUEUE_CHECK_EVERY_INTERVALS *
        (QUEUE_CHECK_FAILURES_BEFORE_ALARM + 2) +
        120,
    );
    stop();
    warn.mockRestore();

    // Checking RESUMED after the deadline rather than wedging on the first.
    expect(started).toBeGreaterThan(1);
    // And the watchdog said so itself, which is the whole point: a monitor
    // that cannot read must not be indistinguishable from a healthy queue.
    expect(countOf("dropbox_queue_check_failed")).toBe(1);
  });
});

describe("what reaches the transport", () => {
  it("logs the detail object as pino's merge object and the message second", () => {
    // Swapping the two arguments is silent: pino would log the message string
    // as the merge object and drop every field. Nothing else in this file reads
    // `logger.error`'s arguments, so the whole payload was unasserted at the
    // point it actually leaves the process.
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps } = makeDeps({
      holdTick: held,
      readQueueHealth: async () => stalled(),
    });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    return wait(WINDOW_MS).then(() => {
      stop();
      release();

      const ours = error.mock.calls.filter(
        (c) => typeof c[1] === "string" && c[1].includes("has not moved"),
      );
      expect(ours).toHaveLength(1);
      expect(ours[0]![0]).toMatchObject({ reportId: 7 });
      // And every value in it is a number: no jobsite name, no Dropbox path,
      // no stored error body can reach a log line or a Sentry event.
      for (const value of Object.values(
        ours[0]![0] as Record<string, unknown>,
      )) {
        expect(typeof value).toBe("number");
      }
    });
  });

  it("passes the job type as the second argument to the capture", () => {
    // Everything in this file counts by `c[1]`. If the runner ever passed the
    // type positionally differently, every count here would silently read zero
    // and every assertion would still pass.
    const { deps } = makeDeps({ readQueueHealth: async () => stalled() });
    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    return wait(WINDOW_MS).then(() => {
      stop();
      const call = captureJobError.mock.calls.find(
        (c) => c[1] === "dropbox_queue_not_draining",
      );
      expect(call).toBeDefined();
      expect(call![0]).toBeInstanceOf(Error);
      expect((call![0] as Error).message).toContain("has not moved");
    });
  });
});

describe("the watchdog's own failures", () => {
  it("keeps the sweeper ticking when the read rejects", async () => {
    const { deps } = makeDeps({
      readQueueHealth: async () => {
        throw new Error("database went away");
      },
    });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    await wait(WINDOW_MS);
    stop();

    // The tick is what delivers to the client. A monitoring read must never be
    // able to stop it.
    expect(
      (deps.store.markReportsBehind as ReturnType<typeof vi.fn>).mock.calls
        .length,
    ).toBeGreaterThan(1);
  });

  it("keeps CHECKING after a rejected read, which is what the finally buys", async () => {
    // If the in-flight flag were cleared on the success path only, one rejected
    // read would wedge it true and disable the watchdog for the life of the
    // process. That is the same hazard as the tick's own guard, and
    // `connectionTimeoutMillis` is deliberately unset on the pool, so a read
    // waiting for a connection is bounded only by the statements holding them.
    let attempts = 0;
    const { deps } = makeDeps({
      readQueueHealth: async () => {
        attempts += 1;
        throw new Error("database went away");
      },
    });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    await wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * 3 + 60);
    stop();

    expect(attempts).toBeGreaterThan(1);
  });

  it("keeps checking even when the failure handling itself throws", async () => {
    // This is what makes the clear a `finally` rather than a trailing `then`.
    // While the catch is total the two are equivalent, and a mutation proved
    // it: swapping them changed nothing. They diverge when the catch itself
    // throws, which is reachable, because reporting the failure is the thing
    // most likely to be broken during the incident that caused it.
    let attempts = 0;
    const { deps } = makeDeps({
      readQueueHealth: async () => {
        attempts += 1;
        throw new Error("database went away");
      },
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {
      throw new Error("the logger is broken too");
    });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    await wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * 3 + 60);
    stop();
    warn.mockRestore();

    // Without the `finally`, the first throw inside the catch leaves the
    // in-flight flag set and the watchdog never reads again.
    expect(attempts).toBeGreaterThan(1);
  });

  it("says so itself once the reads keep failing", async () => {
    // Swallowing protects delivery, which is right. Swallowing ALONE deletes
    // the monitor, which is not: the failure most likely to strand the queue is
    // also the one most likely to break this read.
    const { deps } = makeDeps({
      readQueueHealth: async () => {
        throw new Error("database went away");
      },
    });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    await wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * 4 + 80);
    stop();

    expect(countOf("dropbox_queue_check_failed")).toBe(1);
  });
});

describe("shutdown", () => {
  it("a read that REJECTS after the poller stops raises nothing either", () => {
    // Only the resolve arm's fence had a test. Without the same guard on the
    // catch arm, a read rejecting after `stop()` still advances the failure
    // counter and can emit `dropbox_queue_check_failed` from a dead poller.
    let fail: (err: Error) => void = () => {};
    const pending = new Promise<QueueHealthReading>((_, reject) => {
      fail = reject;
    });
    const { deps } = makeDeps({ readQueueHealth: () => pending });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    return wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS + 60).then(() => {
      stop();
      captureJobError.mockClear();
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
      fail(new Error("database went away"));
      return wait(40).then(() => {
        expect(countOf("dropbox_queue_check_failed")).toBe(0);
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });
});

describe("nothing escapes as an unhandled rejection", () => {
  it("stays clean even when the failure handling itself throws", () => {
    // The stated reason the chain ends in a bare catch. Asserting only that
    // reads continue does not test it: the `finally` alone delivers that. An
    // unhandled rejection is what Node can be configured to treat as fatal,
    // and it would take the API down over a monitoring read.
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => seen.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const { deps } = makeDeps({
      readQueueHealth: async () => {
        throw new Error("database went away");
      },
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {
      throw new Error("the logger is broken too");
    });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    return wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * 3 + 80).then(() => {
      stop();
      warn.mockRestore();
      process.off("unhandledRejection", onUnhandled);

      expect(seen).toEqual([]);
    });
  });
});

describe("shutdown (fence)", () => {
  it("a read still in flight when the poller stops cannot raise afterwards", async () => {
    // `pg` cannot cancel a query, so an in-flight read cannot be stopped. It is
    // made unable to WRITE instead.
    //
    // WHAT IT ACTUALLY BUYS, corrected after review: not protection of a NEW
    // poller's latch, which is impossible anyway because every poller holds its
    // own closure state and cannot see the old one's. What it buys is that a
    // stopped poller emits no log line and no Sentry event, which is what this
    // test asserts.
    let release: (value: QueueHealthReading) => void = () => {};
    const pending = new Promise<QueueHealthReading>((resolve) => {
      release = resolve;
    });
    const { deps } = makeDeps({ readQueueHealth: () => pending });

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    await wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS + 40);
    stop();

    captureJobError.mockClear();
    const error = vi.spyOn(logger, "error");
    // A TERMINAL reading, not a stalled one, and the difference is what makes
    // this test able to fail. A stalled reading needs a full run of readings
    // before it alarms, so one arriving late changes nothing whether it is
    // fenced or not: the first version of this test released a stalled reading
    // and passed with the fence deleted. The terminal alarm fires on a single
    // reading, so it can see the fence.
    release({ ...healthy(), undeliverableCount: 1 });
    await wait(30);

    expect(countOf("dropbox_undeliverable")).toBe(0);
    expect(error).not.toHaveBeenCalled();
  });
});
