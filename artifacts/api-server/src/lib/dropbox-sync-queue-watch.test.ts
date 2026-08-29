import { describe, expect, it } from "vitest";
import {
  BACKOFF_CEILING_MS,
  QUEUE_CHECK_EVERY_INTERVALS,
  QUEUE_STALL_CHECKS,
  SYNC_TICK_MS,
  decideQueueHealth,
  freshQueueWatchState,
  type QueueWatchState,
} from "./dropbox-sync-runner";
import { SYNC_CEILING_MS } from "./dropbox-sync-eligibility";
import { MAX_PERMANENT_SYNC_FAILURES } from "@workspace/db/schema";
import type { QueueHealthReading } from "./dropbox-sync-store";

/**
 * The queue watchdog's rule, driven directly.
 *
 * It is a pure function for the reason `decideSyncEligibility` is: the store it
 * reads from cannot be imported by `pnpm run test`, so a rule written inside
 * the read would be a rule no assertion could reach.
 */

const NOW = new Date("2026-08-29T12:00:00.000Z");

function reading(over: Partial<QueueHealthReading> = {}): QueueHealthReading {
  return {
    headReportId: null,
    headBehindSince: null,
    serviceableCount: 0,
    undeliverableCount: 0,
    now: NOW,
    ...over,
  };
}

/** Feed a sequence of readings through, returning every alarm in order. */
function run(readings: QueueHealthReading[], from?: QueueWatchState) {
  let state = from ?? freshQueueWatchState();
  const alarms = [];
  for (const r of readings) {
    const step = decideQueueHealth(r, state);
    state = step.next;
    alarms.push(step.alarms);
  }
  return { state, alarms };
}

const stuck = reading({ headReportId: 7, serviceableCount: 1 });

describe("the stall rule", () => {
  it("says nothing while the head keeps changing, which is a queue draining", () => {
    const { alarms } = run([
      reading({ headReportId: 7 }),
      reading({ headReportId: 8 }),
      reading({ headReportId: 9 }),
      reading({ headReportId: 10 }),
      reading({ headReportId: 11 }),
    ]);

    expect(alarms.flat()).toEqual([]);
  });

  it("says nothing on an empty queue, however long it stays empty", () => {
    // The ordinary production state. `headReportId: null` must RESET the
    // counter rather than accumulate, or an idle weekend raises an alarm.
    const { alarms, state } = run([reading(), reading(), reading(), reading()]);

    expect(alarms.flat()).toEqual([]);
    expect(state.sameHeadFor).toBe(1);
  });

  it("raises once the same report has held the head for the full run of checks", () => {
    const { alarms } = run([stuck, stuck, stuck]);

    expect(alarms[0]).toEqual([]);
    expect(alarms[1]).toEqual([]);
    expect(alarms[2]).toHaveLength(1);
    expect(alarms[2]![0]!.jobType).toBe("dropbox_queue_not_draining");
  });

  it("does not raise one check early", () => {
    // Pins the boundary from the other side. Without this, changing
    // QUEUE_STALL_CHECKS to 1 leaves the test above green.
    const { alarms } = run(Array(QUEUE_STALL_CHECKS - 1).fill(stuck));

    expect(alarms.flat()).toEqual([]);
  });

  it("raises ONCE for a sustained stall, not once per check", () => {
    const { alarms } = run(Array(QUEUE_STALL_CHECKS + 6).fill(stuck));

    expect(alarms.flat()).toHaveLength(1);
  });

  it("goes quiet and re-arms when the queue starts moving again", () => {
    const { alarms } = run([
      ...Array(QUEUE_STALL_CHECKS).fill(stuck),
      reading({ headReportId: 8 }),
      ...Array(QUEUE_STALL_CHECKS).fill(reading({ headReportId: 9 })),
    ]);

    // One for the first stall, one for the second. The clearing is what makes
    // the second possible: a latch cleared only at the alarm's own return path
    // stays set through every healthy check and silences the next real fault
    // for the life of the process, which is a defect this subsystem has had.
    expect(alarms.flat()).toHaveLength(2);
  });

  it("raises again for a NEW stalled head, and that is not spam", () => {
    // Worth being exact, because the obvious expectation is wrong and the first
    // version of this test asserted it. A head that changes means a report
    // really did leave the queue, so the second stall is a second fault, not
    // the first one echoing.
    //
    // What bounds it is the window, not the latch: a fresh alarm costs a full
    // QUEUE_STALL_CHECKS of readings on the new head, so the rate can never
    // exceed one alarm per stall window however the head rotates. A queue
    // draining normally changes its head every tick and reaches neither.
    const { alarms } = run([
      ...Array(QUEUE_STALL_CHECKS).fill(stuck),
      ...Array(QUEUE_STALL_CHECKS).fill(
        reading({ headReportId: 8, serviceableCount: 1 }),
      ),
    ]);

    expect(alarms.flat()).toHaveLength(2);
  });

  it("cannot exceed one alarm per stall window, however the head rotates", () => {
    // The rate bound, asserted directly rather than inferred. A head that
    // advances by one on every single reading is the worst case for alarm
    // volume, and it produces none at all.
    const rotating = Array.from({ length: 30 }, (_, i) =>
      reading({ headReportId: 100 + i, serviceableCount: 30 - i }),
    );

    expect(run(rotating).alarms.flat()).toEqual([]);
  });

  it("carries ids, counts and durations, and nothing else", () => {
    const behindSince = new Date(NOW.getTime() - 42 * 60_000);
    const { alarms } = run(
      Array(QUEUE_STALL_CHECKS).fill(
        reading({
          headReportId: 7,
          headBehindSince: behindSince,
          serviceableCount: 4,
        }),
      ),
    );

    const alarm = alarms.flat()[0]!;
    expect(alarm.detail).toEqual({
      reportId: 7,
      unchangedForChecks: QUEUE_STALL_CHECKS,
      serviceableCount: 4,
      behindForMs: 42 * 60_000,
    });
    // The payload is a Sentry event and a log line, and `observability.ts` says
    // jobsite media and Dropbox credentials must not ride one. Every value here
    // is a number, so a later edit that reaches for `projects.name`, the
    // Dropbox path, or the stored error body fails this rather than shipping a
    // client's jobsite into an error tracker.
    for (const value of Object.values(alarm.detail)) {
      expect(typeof value).toBe("number");
    }
  });

  it("reports a missing anchor as a duration it refuses to invent", () => {
    const { alarms } = run(Array(QUEUE_STALL_CHECKS).fill(stuck));

    // `stuck` has no `headBehindSince`. A null anchor is normal for up to one
    // tick after any delivery, so it is not itself the fault being reported;
    // the fault is that the head has not moved. -1 says "not measurable" rather
    // than reporting an age computed from a missing value.
    expect(alarms.flat()[0]!.detail.behindForMs).toBe(-1);
  });
});

describe("the terminal rule", () => {
  it("raises as soon as one report is past the cap, with no threshold to wait out", () => {
    const { alarms } = run([reading({ undeliverableCount: 1 })]);

    expect(alarms[0]).toHaveLength(1);
    expect(alarms[0]![0]!.jobType).toBe("dropbox_undeliverable");
    expect(alarms[0]![0]!.detail).toEqual({ undeliverableCount: 1 });
  });

  it("raises once, not once per check", () => {
    const { alarms } = run(Array(5).fill(reading({ undeliverableCount: 2 })));

    expect(alarms.flat()).toHaveLength(1);
  });

  it("re-arms only when the count returns to zero", () => {
    const { alarms } = run([
      reading({ undeliverableCount: 1 }),
      reading({ undeliverableCount: 3 }),
      reading({ undeliverableCount: 0 }),
      reading({ undeliverableCount: 1 }),
    ]);

    expect(alarms.flat()).toHaveLength(2);
  });

  it("is independent of the stall rule, and both can fire on one reading", () => {
    // Separate latches on purpose: a queue can be stalled by a report that is
    // not the dead-lettered one, and silencing either behind the other loses a
    // signal.
    const both = reading({
      headReportId: 7,
      serviceableCount: 1,
      undeliverableCount: 1,
    });
    const { alarms } = run(Array(QUEUE_STALL_CHECKS).fill(both));

    expect(
      alarms
        .flat()
        .map((a) => a.jobType)
        .sort(),
    ).toEqual(["dropbox_queue_not_draining", "dropbox_undeliverable"]);
  });
});

describe("a reading that arrives clears the failure counter", () => {
  it("resets it, so three scattered failures never reach the alarm", () => {
    const from: QueueWatchState = {
      ...freshQueueWatchState(),
      consecutiveFailures: 2,
    };

    expect(decideQueueHealth(reading(), from).next.consecutiveFailures).toBe(0);
  });
});

describe("the cadence is bounded by the constants that actually bound it", () => {
  it("cannot mistake a report riding the ceiling for a stalled head", () => {
    // THE INVARIANT, not a literal pin. Measured on this exact subsystem:
    // lowering SYNC_CEILING_MS with its `toBe` pin updated in the same edit
    // passed 1889 of 1889 tests, because whoever changes a constant changes the
    // literal beside it. A relationship no single literal satisfies does not
    // die that way.
    //
    // A report edited continuously is forced eligible by the ceiling and taken
    // by the sweeper inside it. If the watchdog could conclude "stalled" in
    // less time than that, it would raise on the ceiling doing its job.
    const windowMs =
      QUEUE_CHECK_EVERY_INTERVALS * SYNC_TICK_MS * QUEUE_STALL_CHECKS;

    expect(windowMs).toBeGreaterThan(SYNC_CEILING_MS);
  });

  it("does not depend on the backoff ladder, which is why no age is used", () => {
    // Stated as an assertion so the reasoning cannot quietly stop being true.
    // `sweeperMayServe` excludes a report inside its backoff, so time spent
    // waiting correctly is never counted towards a stall. Were it counted, this
    // window would have to exceed a ladder that has no bound at all: the curve
    // reaches BACKOFF_CEILING_MS and stays there, with nothing capping the
    // number of transient failures, and the permanent ladder adds
    // 5+10+15+20 minutes on top before a row even reaches the cap.
    const unboundedLadderMs =
      BACKOFF_CEILING_MS * 4 +
      5 *
        60_000 *
        ((MAX_PERMANENT_SYNC_FAILURES * (MAX_PERMANENT_SYNC_FAILURES + 1)) / 2);
    const windowMs =
      QUEUE_CHECK_EVERY_INTERVALS * SYNC_TICK_MS * QUEUE_STALL_CHECKS;

    // The window is deliberately FAR SHORTER than any legitimate wait. That is
    // only safe because waits are excluded from the population rather than
    // waited out, and this asserts the two facts are inconsistent unless that
    // exclusion holds.
    expect(windowMs).toBeLessThan(unboundedLadderMs);
  });
});
