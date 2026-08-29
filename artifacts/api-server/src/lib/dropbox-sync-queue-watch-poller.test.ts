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
} = await import("./dropbox-sync-runner");
const { logger } = await import("./logger");
import type { DropboxSyncDeps, SyncTickResult } from "./dropbox-sync-runner";
import type {
  DropboxSyncStore,
  QueueHealthReading,
} from "./dropbox-sync-store";

const INTERVAL_MS = 5;
/** One full run of readings that concludes "stalled", plus slack for the loop. */
const WINDOW_MS =
  INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * (QUEUE_STALL_CHECKS + 1) + 60;

const NOW = new Date("2026-08-29T12:00:00.000Z");

function healthy(): QueueHealthReading {
  return {
    headReportId: null,
    headBehindSince: null,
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
    recordSuccess: vi.fn(async () => {}),
    recordNothingToSend: vi.fn(async () => {}),
    recordPermanentFailure: vi.fn(async () => {}),
    deadLetter: vi.fn(async () => {}),
    recordTransientFailure: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    clearDeepTransientBackoff: vi.fn(async () => 0),
  } satisfies Record<keyof DropboxSyncStore, ReturnType<typeof vi.fn>> &
    DropboxSyncStore;

  return {
    reads: () => reads,
    deps: {
      store,
      uploader: {
        ensureFolder: vi.fn(async () => {}),
        uploadPdf: vi.fn(async () => {}),
      },
      ensureFreshPdf: vi.fn(async () => "/var/data/pdfs/report-7.pdf"),
      pdfSizeBytes: vi.fn(async () => 1_000),
      config: {
        rootFolder: "TME",
        syncEpoch: new Date("2026-01-01T00:00:00.000Z"),
      },
    } as unknown as DropboxSyncDeps,
  };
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

    const stop = startDropboxSyncPoller(deps, INTERVAL_MS);
    // Long enough for several cadences to come round while the first read hangs.
    await wait(INTERVAL_MS * QUEUE_CHECK_EVERY_INTERVALS * 4 + 60);
    stop();
    release(healthy());

    expect(started).toBe(1);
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
  it("a read still in flight when the poller stops cannot raise afterwards", async () => {
    // `pg` cannot cancel a query, so an in-flight read cannot be stopped. It is
    // made unable to WRITE instead. Without the fence, a reading started by a
    // stopped poller lands afterwards and stamps a latch that a newly started
    // poller then reads as "already reported", suppressing a real alarm.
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
