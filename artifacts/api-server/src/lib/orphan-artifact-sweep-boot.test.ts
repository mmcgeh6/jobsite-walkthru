import { describe, it, expect, vi, beforeEach } from "vitest";
import { deletionArmed, startOrphanSweep } from "./orphan-artifact-sweep-boot";
import {
  DISK_CRITICAL_BYTES,
  DISK_LOW_BYTES,
  ORPHAN_SWEEP_INTERVAL_MS,
  type OrphanSweepResult,
} from "./orphan-artifact-sweep";

vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const HEALTHY_DISK = {
  totalBytes: 10 * DISK_LOW_BYTES,
  freeBytes: 5 * DISK_LOW_BYTES,
};

function empty(over: Partial<OrphanSweepResult> = {}): OrphanSweepResult {
  return {
    removedScreenshotDirs: [],
    removedPdfs: [],
    removedStagedPhotos: [],
    wouldRemove: [],
    refused: [],
    disk: HEALTHY_DISK,
    ...over,
  };
}

function log() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function fakeTimer() {
  const unref = vi.fn();
  // Typed as what index.ts passes, so the recorded arguments carry real types
  // rather than the empty tuple an argumentless vi.fn() infers.
  const spy = vi.fn((_cb: () => void, _ms?: number) => ({ unref }));
  return {
    spy,
    unref,
    setIntervalFn: spy as unknown as typeof setInterval,
  };
}

/** The message of every call to one level, so an assertion can name the text. */
function messages(fn: ReturnType<typeof vi.fn>): string[] {
  return fn.mock.calls.map((call) => String(call[1] ?? ""));
}

describe("starting the sweep", () => {
  it("runs once immediately", async () => {
    // Without this a service restarting more often than the interval never
    // sweeps at all, because every restart clears the timer before it fires.
    const run = vi.fn().mockResolvedValue(empty());
    const { setIntervalFn } = fakeTimer();
    startOrphanSweep({ run, setIntervalFn, log: log() });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("schedules the rest on the interval", () => {
    const run = vi.fn().mockResolvedValue(empty());
    const { spy, setIntervalFn } = fakeTimer();
    startOrphanSweep({ run, setIntervalFn, log: log() });
    expect(spy.mock.calls[0]?.[1]).toBe(ORPHAN_SWEEP_INTERVAL_MS);
  });

  it("unrefs the timer so it cannot hold a shutdown open", () => {
    const run = vi.fn().mockResolvedValue(empty());
    const { unref, setIntervalFn } = fakeTimer();
    startOrphanSweep({ run, setIntervalFn, log: log() });
    expect(unref).toHaveBeenCalledTimes(1);
  });
});

describe("one pass at a time", () => {
  it("skips a tick while a pass is still running", async () => {
    // Two removers deciding about the same entry from two different views of
    // the database is the thing this prevents.
    let release!: (r: OrphanSweepResult) => void;
    const run = vi.fn(
      () => new Promise<OrphanSweepResult>((res) => (release = res)),
    );
    const { spy, setIntervalFn } = fakeTimer();
    const l = log();
    startOrphanSweep({ run, setIntervalFn, log: l });

    const tick = spy.mock.calls[0]?.[0] as () => void;
    tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(messages(l.warn)).toContain(
      "orphaned artifact reclamation still running; skipping a tick",
    );

    release(empty());
    // A macrotask, not two microtasks: the latch is released in a `finally`
    // behind `.then().catch()`, so draining a fixed number of microtask turns
    // measures the length of that chain rather than the latch.
    await new Promise(setImmediate);
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("releases the latch after a pass REJECTS", async () => {
    // A rejected pass that kept the latch would stop reclamation for the life
    // of the process, which is the failure the sweep exists to prevent, arriving
    // through the guard against overlap.
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(empty());
    const { spy, setIntervalFn } = fakeTimer();
    const l = log();
    startOrphanSweep({ run, setIntervalFn, log: l });
    await new Promise(setImmediate);

    expect(messages(l.error)).toContain(
      "could not reclaim orphaned report artifacts; disk will not be freed",
    );

    const tick = spy.mock.calls[0]?.[0] as () => void;
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("what the pass says about the disk", () => {
  it("reports free space at info when there is room", async () => {
    const run = vi.fn().mockResolvedValue(empty());
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(messages(l.info)).toContain("free space on the artifact volume");
  });

  it("warns when free space is low", async () => {
    const run = vi.fn().mockResolvedValue(
      empty({
        disk: { totalBytes: 10_000_000_000, freeBytes: DISK_LOW_BYTES - 1 },
      }),
    );
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(l.info).not.toHaveBeenCalled();
    expect(messages(l.warn).join(" ")).toContain("free space");
  });

  it("errors when the next walkthrough can no longer land", async () => {
    // The whole point of the gauge: a full disk stops report generation and the
    // resulting error names anything but the disk.
    const run = vi.fn().mockResolvedValue(
      empty({
        disk: {
          totalBytes: 10_000_000_000,
          freeBytes: DISK_CRITICAL_BYTES - 1,
        },
      }),
    );
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(messages(l.error).join(" ")).toContain("nearly full");
  });

  it("says so when the platform cannot answer", async () => {
    const run = vi.fn().mockResolvedValue(empty({ disk: null }));
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(messages(l.warn)).toContain(
      "could not read free space on the artifact volume",
    );
  });

  it("reports the disk on a pass skipped for generation", async () => {
    // The reading is logged BEFORE the early return. A `return` above it throws
    // away the reading taken when the disk is busiest.
    const run = vi
      .fn()
      .mockResolvedValue(empty({ skippedForGeneration: true }));
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(messages(l.info)).toContain("free space on the artifact volume");
    expect(messages(l.warn)).toContain(
      "a report was being generated; orphaned artifacts not reclaimed this pass",
    );
  });
});

describe("what the pass says about what it removed", () => {
  it("stays quiet when there was nothing to reclaim", async () => {
    const run = vi.fn().mockResolvedValue(empty());
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(messages(l.warn)).not.toContain(
      "reclaimed orphaned report artifacts",
    );
  });

  it("counts each population separately", async () => {
    const run = vi.fn().mockResolvedValue(
      empty({
        removedScreenshotDirs: ["/a/report_x"],
        removedPdfs: ["/a/one.pdf", "/a/two.pdf"],
        removedStagedPhotos: ["/a/staged"],
      }),
    );
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    const call = l.warn.mock.calls.find(
      (c) => c[1] === "reclaimed orphaned report artifacts",
    );
    expect(call?.[0]).toMatchObject({
      removedScreenshotDirs: 1,
      removedPdfs: 2,
      removedStagedPhotos: 1,
    });
  });

  it("speaks up for a refusal even when nothing was removed", async () => {
    // "Anything the sweep declines to touch is named in the log rather than
    // passed over" is the card's own acceptance criterion.
    const run = vi
      .fn()
      .mockResolvedValue(
        empty({ refused: [{ path: "/a/weird", reason: "not-a-directory" }] }),
      );
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    const call = l.warn.mock.calls.find(
      (c) =>
        c[1] === "declined to touch some artifacts; they stay on the volume",
    );
    expect(call?.[0]).toMatchObject({ refusedTotal: 1 });
  });

  it("caps the refusal list it prints but not the count", async () => {
    // A pass that refuses two hundred entries must not write two hundred paths
    // into one log line; the total is what tells an operator to look.
    const refused = Array.from({ length: 25 }, (_, i) => ({
      path: `/a/${i}`,
      reason: "not-a-directory" as const,
    }));
    const run = vi.fn().mockResolvedValue(empty({ refused }));
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    const call = l.warn.mock.calls.find(
      (c) =>
        c[1] === "declined to touch some artifacts; they stay on the volume",
    );
    expect(call?.[0]).toMatchObject({ refusedTotal: 25 });
    expect((call?.[0] as { refused: unknown[] }).refused).toHaveLength(20);
  });
});

describe("whether deletion is armed", () => {
  it("is disarmed when the variable is absent", () => {
    expect(deletionArmed({})).toBe(false);
  });

  it("is armed only by the exact string", () => {
    expect(deletionArmed({ ORPHAN_SWEEP_DELETE: "true" })).toBe(true);
  });

  it("is NOT armed by a value that merely looks set", () => {
    // A truthiness test would arm on every one of these, which turns the
    // variable meant to disarm the reclaimer into the thing that armed it.
    for (const value of ["false", "0", "no", "off", "TRUE", "1", " true", ""]) {
      expect(deletionArmed({ ORPHAN_SWEEP_DELETE: value })).toBe(false);
    }
  });
});

describe("what the rehearsal says", () => {
  it("names the paths it would take, and says how to arm it", async () => {
    // The list IS the outcome here, unlike a removal where the number is: the
    // only reason to run disarmed is for a person to read it against the
    // reports they know exist.
    const run = vi
      .fn()
      .mockResolvedValue(empty({ wouldRemove: ["/a/report_x", "/a/one.pdf"] }));
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    const call = l.warn.mock.calls.find((c) =>
      String(c[1]).includes("NOT removed"),
    );
    expect(call?.[0]).toMatchObject({
      wouldRemove: ["/a/report_x", "/a/one.pdf"],
      wouldRemoveTotal: 2,
    });
    expect(String(call?.[1])).toContain("ORPHAN_SWEEP_DELETE=true");
  });

  it("does NOT claim anything was reclaimed", async () => {
    // A log line reading "removed" about bytes still on disk is the lie this
    // whole split exists to prevent.
    const run = vi.fn().mockResolvedValue(empty({ wouldRemove: ["/a/x"] }));
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(messages(l.warn)).not.toContain(
      "reclaimed orphaned report artifacts",
    );
  });

  it("stays quiet when a rehearsal finds nothing", async () => {
    const run = vi.fn().mockResolvedValue(empty());
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(messages(l.warn).join(" ")).not.toContain("NOT removed");
  });

  it("reports an ARMED pass separately, and as a removal", async () => {
    const run = vi
      .fn()
      .mockResolvedValue(empty({ removedScreenshotDirs: ["/a/report_x"] }));
    const l = log();
    startOrphanSweep({ run, setIntervalFn: fakeTimer().setIntervalFn, log: l });
    await new Promise(setImmediate);
    expect(messages(l.warn)).toContain("reclaimed orphaned report artifacts");
    expect(messages(l.warn).join(" ")).not.toContain("NOT removed");
  });
});
