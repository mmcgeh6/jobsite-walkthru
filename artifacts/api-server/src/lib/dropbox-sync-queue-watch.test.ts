import { describe, expect, it } from "vitest";
import {
  BACKOFF_CEILING_MS,
  QUEUE_CHECK_EVERY_INTERVALS,
  QUEUE_STALL_CHECKS,
  QUEUE_OUTAGE_CHECKS,
  SYNC_TICK_MS,
  decideQueueHealth,
  noteQueueCheckFailure,
  QUEUE_CHECK_FAILURES_BEFORE_ALARM,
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
    headSyncedAt: null,
    oldestReportId: null,
    oldestSyncedAt: null,
    behindCount: 0,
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
    // Driven off the constant, never a literal count. Raising
    // QUEUE_STALL_CHECKS with a hardcoded three here would have left this test
    // asserting the old behaviour under its own name.
    const { alarms } = run(Array(QUEUE_STALL_CHECKS).fill(stuck));

    for (const earlier of alarms.slice(0, -1)) {
      expect(earlier).toEqual([]);
    }
    expect(alarms.at(-1)).toHaveLength(1);
    expect(alarms.at(-1)![0]!.jobType).toBe("dropbox_queue_not_draining");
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
      serviceableCount: 4,
      behindCount: 0,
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

describe("a head that was delivered and came back is not a stalled head", () => {
  it("does not alarm when the head is redelivered between readings", () => {
    // The false positive an id-only comparison produces, and it is ordinary
    // operation rather than an edge: a project manager editing one report has
    // it delivered, edited, and delivered again, keeping its id throughout.
    const delivered = (atMs: number) =>
      reading({
        headReportId: 7,
        serviceableCount: 1,
        headSyncedAt: new Date(atMs),
      });

    const { alarms } = run([
      delivered(1_000),
      delivered(2_000),
      delivered(3_000),
      delivered(4_000),
      delivered(5_000),
    ]);

    expect(alarms.flat()).toEqual([]);
  });

  it("DOES alarm when the same head is never delivered, whatever its anchor does", () => {
    // The failure the pair must still catch, and the reason the anchor is not
    // the discriminator. A report looping through mark, nothing-to-send, mark
    // presents a FRESH anchor on every reading while the client receives
    // nothing. Comparing anchors would call that healthy for ever.
    const looping = (anchorMs: number) =>
      reading({
        headReportId: 7,
        serviceableCount: 1,
        headBehindSince: new Date(anchorMs),
        headSyncedAt: null,
      });

    const { alarms } = run(
      Array.from({ length: QUEUE_STALL_CHECKS }, (_, i) =>
        looping(NOW.getTime() - 60_000 + i * 1_000),
      ),
    );

    expect(alarms.flat()).toHaveLength(1);
    expect(alarms.flat()[0]!.jobType).toBe("dropbox_queue_not_draining");
  });

  it("treats a delivery as progress even when the report stays at the head", () => {
    // Two readings stuck, then a delivery, then two more. The delivery resets
    // the run, so the total never reaches the threshold.
    const stuckAt = (syncedMs: number | null) =>
      reading({
        headReportId: 7,
        serviceableCount: 1,
        headSyncedAt: syncedMs === null ? null : new Date(syncedMs),
      });

    const { alarms } = run([
      stuckAt(1_000),
      stuckAt(1_000),
      stuckAt(9_000),
      stuckAt(9_000),
    ]);

    expect(alarms.flat()).toEqual([]);
  });
});

describe("the outage rule, which the serviceable head cannot see", () => {
  /**
   * What a revoked token or a Dropbox outage actually looks like in the
   * database: every report parked behind a backoff, so `sweeperMayServe`
   * excludes all of them and the serviceable head is null. The first rule
   * correctly reads that as an empty queue. Nothing else in the runner raises
   * anything on the transient path.
   */
  const parked = reading({
    headReportId: null,
    serviceableCount: 0,
    behindCount: 6,
    oldestReportId: 11,
    oldestSyncedAt: null,
  });

  it("stays quiet through a legitimate deep backoff", () => {
    const { alarms } = run(Array(QUEUE_OUTAGE_CHECKS - 1).fill(parked));

    expect(alarms.flat()).toEqual([]);
  });

  it("raises when nothing has been delivered across the whole window", () => {
    const { alarms } = run(Array(QUEUE_OUTAGE_CHECKS).fill(parked));

    expect(alarms.flat()).toHaveLength(1);
    expect(alarms.flat()[0]!.jobType).toBe("dropbox_delivery_stopped");
  });

  it("says the queue is not empty even though nothing is serviceable", () => {
    // The signature of this incident, and the reason both numbers are in the
    // payload: six reports waiting, none of them serviceable. A reader seeing
    // serviceableCount 0 alone would conclude there was nothing to do.
    const { alarms } = run(Array(QUEUE_OUTAGE_CHECKS).fill(parked));

    expect(alarms.flat()[0]!.detail).toEqual({
      reportId: 11,
      unchangedForChecks: QUEUE_OUTAGE_CHECKS,
      behindCount: 6,
      serviceableCount: 0,
    });
  });

  it("stays quiet while deliveries keep landing, however slowly", () => {
    // A delivery moves `synced_at` on the oldest report, and only a delivery
    // can. A queue draining slowly therefore never reaches the run length,
    // however long the backoffs between deliveries are: this drives twice the
    // window with one delivery per reading.
    const deliveringAt = (ms: number) => ({
      ...parked,
      oldestSyncedAt: new Date(ms),
    });
    const { alarms } = run(
      Array.from({ length: QUEUE_OUTAGE_CHECKS * 2 }, (_, i) =>
        deliveringAt(NOW.getTime() - i * 1_000),
      ),
    );

    expect(alarms.flat()).toEqual([]);
  });

  it("raises again if delivery stops after having resumed", () => {
    // The latch clears on progress, so a second outage is a second alarm. The
    // first version of this test repeated ONE delivered reading and expected
    // silence, which was wrong: a queue that delivered once and then stopped
    // has stopped, and saying so is the whole job.
    const { alarms } = run([
      ...Array(QUEUE_OUTAGE_CHECKS).fill(parked),
      { ...parked, oldestSyncedAt: new Date(NOW.getTime()) },
      ...Array(QUEUE_OUTAGE_CHECKS).fill({
        ...parked,
        oldestSyncedAt: new Date(NOW.getTime()),
      }),
    ]);

    expect(alarms.flat()).toHaveLength(2);
  });

  it("is independent of the stall rule, which cannot see this at all", () => {
    // The whole point. In this reading the serviceable head is null, so the
    // stall rule reads a healthy empty queue and says nothing. If a future
    // change made the stall rule fire here instead, this asserts which alarm
    // carries the outage.
    const { alarms } = run(Array(QUEUE_OUTAGE_CHECKS).fill(parked));

    expect(alarms.flat().map((a) => a.jobType)).toEqual([
      "dropbox_delivery_stopped",
    ]);
  });

  it("its window clears the longest legitimate gap between deliveries", () => {
    // A RELATIONSHIP against the constant that actually bounds it. Over the
    // unfiltered population the gap to beat is not the ceiling but the backoff:
    // a single report can legitimately wait BACKOFF_CEILING_MS before its next
    // attempt, and one more tick before anyone notices it succeeded.
    const windowMs =
      QUEUE_CHECK_EVERY_INTERVALS * SYNC_TICK_MS * (QUEUE_OUTAGE_CHECKS - 1);

    expect(windowMs).toBeGreaterThan(BACKOFF_CEILING_MS + SYNC_TICK_MS);
  });
});

describe("the terminal rule", () => {
  it("raises as soon as one report is past the cap, with no threshold to wait out", () => {
    const { alarms } = run([reading({ undeliverableCount: 1 })]);

    expect(alarms[0]).toHaveLength(1);
    expect(alarms[0]![0]!.jobType).toBe("dropbox_undeliverable");
    expect(alarms[0]![0]!.detail).toEqual({
      undeliverableCount: 1,
      newlyUndeliverable: 1,
    });
  });

  it("raises once, not once per check", () => {
    const { alarms } = run(Array(5).fill(reading({ undeliverableCount: 2 })));

    expect(alarms.flat()).toHaveLength(1);
  });

  it("speaks again when a SECOND report joins the first", () => {
    // The hole a boolean latch leaves, found by cross-model review. Once one
    // report is dead-lettered, every later one is silent until somebody clears
    // the first. These are client deliverables that will never arrive.
    const { alarms } = run([
      reading({ undeliverableCount: 1 }),
      reading({ undeliverableCount: 1 }),
      reading({ undeliverableCount: 3 }),
    ]);

    expect(alarms.flat()).toHaveLength(2);
    expect(alarms.flat()[1]!.detail).toEqual({
      undeliverableCount: 3,
      newlyUndeliverable: 2,
    });
  });

  it("re-arms at the lower mark after a partial repair, not only at zero", () => {
    const { alarms } = run([
      reading({ undeliverableCount: 3 }),
      reading({ undeliverableCount: 1 }),
      reading({ undeliverableCount: 2 }),
    ]);

    // Three, then quiet on the way down, then the rise from one to two speaks.
    expect(alarms.flat()).toHaveLength(2);
    expect(alarms.flat()[1]!.detail.newlyUndeliverable).toBe(1);
  });

  it("re-arms fully once the count returns to zero", () => {
    const { alarms } = run([
      reading({ undeliverableCount: 1 }),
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
    // MINUS ONE. N readings are separated by N-1 gaps, and the first version of
    // this multiplied by N: three readings five minutes apart span ten minutes,
    // which is the ceiling exactly rather than more than it. The assertion
    // claimed a margin that did not exist, which is worse than no assertion,
    // because it reads as a derivation. Found by cross-model review.
    const windowMs =
      QUEUE_CHECK_EVERY_INTERVALS * SYNC_TICK_MS * (QUEUE_STALL_CHECKS - 1);

    // PLUS ONE TICK, because eligibility is not delivery: the ceiling makes a
    // report eligible at `behind_since + CEILING` and the sweeper takes it on
    // the first tick at or after that. Asserting only against the ceiling
    // leaves a thirty second window in which a report the sweeper is about to
    // serve can be called stalled.
    expect(windowMs).toBeGreaterThan(SYNC_CEILING_MS + SYNC_TICK_MS);
  });
});

describe("noteQueueCheckFailure", () => {
  const run = (times: number) => {
    let state = freshQueueWatchState();
    const reports: boolean[] = [];
    for (let i = 0; i < times; i += 1) {
      const step = noteQueueCheckFailure(state);
      state = step.next;
      reports.push(step.report);
    }
    return { state, reports };
  };

  it("says nothing until the run reaches the threshold", () => {
    // The assertion the poller test could not make. Driven only through
    // wall-clock timing, setting the constant to 1 still produced exactly one
    // alarm, so nothing separated "after three consecutive failures" from "on
    // the first one": a deploy blip and a real outage looked identical.
    const { reports } = run(QUEUE_CHECK_FAILURES_BEFORE_ALARM - 1);

    expect(reports).toEqual(
      Array(QUEUE_CHECK_FAILURES_BEFORE_ALARM - 1).fill(false),
    );
  });

  it("says it once, on the reading that reaches the threshold", () => {
    const { reports } = run(QUEUE_CHECK_FAILURES_BEFORE_ALARM);

    expect(reports.filter(Boolean)).toHaveLength(1);
    expect(reports.at(-1)).toBe(true);
  });

  it("does not repeat while the reads keep failing", () => {
    const { reports } = run(QUEUE_CHECK_FAILURES_BEFORE_ALARM + 5);

    expect(reports.filter(Boolean)).toHaveLength(1);
  });

  it("keeps counting past the threshold, so the log line stays truthful", () => {
    // `>=` with a latch rather than an equality. With `===`, a counter carried
    // past the threshold by a throw in the log line could never match again.
    const { state } = run(QUEUE_CHECK_FAILURES_BEFORE_ALARM + 2);

    expect(state.consecutiveFailures).toBe(
      QUEUE_CHECK_FAILURES_BEFORE_ALARM + 2,
    );
  });

  it("re-arms after a reading that worked", () => {
    let { state } = run(QUEUE_CHECK_FAILURES_BEFORE_ALARM);
    state = decideQueueHealth(reading(), state).next;

    expect(state.consecutiveFailures).toBe(0);
    expect(state.checkFailureReported).toBe(false);
    expect(noteQueueCheckFailure(state).report).toBe(false);
  });
});
