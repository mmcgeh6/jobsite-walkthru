import { afterEach, describe, expect, it, vi } from "vitest";
import {
  announceState,
  reportPass,
  startWalkthroughPurge,
} from "./walkthrough-purge-boot";
import {
  MIN_ARMED_RETENTION_DAYS,
  PURGE_INTERVAL_MS,
  setWalkthroughPurger,
  type PurgeResult,
  type WalkthroughPurger,
} from "./walkthrough-purge";
import { setWalkthroughArchiveDestination } from "./walkthrough-archive";

function result(over: Partial<PurgeResult> = {}): PurgeResult {
  return {
    armed: true,
    deleted: [],
    alreadyGone: [],
    wouldDelete: [],
    unfenced: 0,
    rowFailures: [],
    strays: [],
    malformed: [],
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
   * ONE PASS AT BOOT, matching the other sweepers. It is what makes the
   * disarmed rehearsal reachable: nothing else in the product can trigger a
   * pass, so without this, reading the list of what WOULD be deleted means
   * waiting out a six hour interval.
   */
  it("schedules a pass and runs one immediately", () => {
    const timer = fakeTimer();
    const run = vi.fn(async () => result());
    startWalkthroughPurge({ run, setIntervalFn: timer.setIntervalFn });

    expect(run).toHaveBeenCalledTimes(1);
    expect(timer.calls).toHaveLength(1);
    expect(timer.calls[0]!.ms).toBe(PURGE_INTERVAL_MS);
  });

  /**
   * The timer is scheduled BEFORE the boot pass runs, so a pass that throws on
   * its way out cannot leave the service with retention never scheduled at all.
   * Asserted by order, because both happening is true either way round.
   */
  it("schedules the timer before it runs the boot pass", () => {
    const order: string[] = [];
    const setIntervalFn = ((fn: () => void, _ms: number) => {
      order.push("scheduled");
      void fn;
      return { unref: () => {} } as unknown as NodeJS.Timeout;
    }) as unknown as typeof setInterval;
    startWalkthroughPurge({
      run: async () => {
        order.push("ran");
        return result();
      },
      setIntervalFn,
    });
    expect(order).toEqual(["scheduled", "ran"]);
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

    // The boot pass has already taken the latch and is still held open, so the
    // first tick below is the one that must be skipped.
    expect(run).toHaveBeenCalledTimes(1);
    const tick = timer.calls[0]!.fn;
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

    // The boot pass is the one that rejects.
    await new Promise((resolve) => setImmediate(resolve));

    expect(log.error).toHaveBeenCalled();
    const tick = timer.calls[0]!.fn;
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

  /**
   * A MALFORMED ROW REACHES AN OPERATOR, and says the folder is fine.
   *
   * The pass skipping such a row is only half the guard: a skip nobody hears
   * about is a row that is never purged and never looked at, which is the
   * client's storage leaking quietly. And the message has to separate itself
   * from the stray one, because a reader who takes "outside the configured
   * folder" at face value goes and edits a dashboard value that is correct.
   */
  it("reports a malformed row separately from a stray, and blames neither the folder", () => {
    const log = spyLog();
    reportPass(
      log,
      result({
        malformed: ["/Site Visits/willow-bend-4/willow-bend-report-7.pdf"],
      }),
    );
    const said = messages(log.error).join(" ");
    expect(said).toContain("could not have written");
    expect(log.error.mock.calls[0]![0]).toMatchObject({
      malformed: ["/Site Visits/willow-bend-4/willow-bend-report-7.pdf"],
      malformedTotal: 1,
    });
    // The two states send a reader to opposite places, so the wording of one
    // must not appear on the other.
    expect(said).not.toContain("outside DROPBOX_ROOT_FOLDER");
    expect(said).not.toContain("folder has moved");
    // AND IT MUST NOT ACQUIT THE CONFIGURATION. The filename test runs before
    // the containment test, so a row counted as malformed may ALSO be outside
    // the folder; this line has no evidence either way. It used to say "inside
    // the configured folder" and "the configuration is fine", and both became
    // false the moment the two checks were reordered.
    expect(said).not.toContain("inside the configured folder");
    expect(said).not.toContain("configuration is fine");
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

/**
 * THE BOOT LINE, added after reading a real production boot log.
 *
 * Every sibling announced itself there and this one printed nothing, so an
 * operator could not tell whether retention had started, was disarmed, or had
 * thrown. All three states are asserted, and each asserts what the OTHER two
 * would have said is absent, because a single line that always fires would
 * satisfy any one of them alone.
 */
describe("announcing what retention will do", () => {
  const configured = { videoFolder: "/Site Visit Videos", hasPurger: true };

  it("says it is off, and points at the line that carries the reason", () => {
    const log = spyLog();
    announceState(log, { videoFolder: null, hasPurger: false }, {});
    expect(messages(log.info).join(" ")).toContain("retention is off");
    // INFO, not WARN: unconfigured is the shipped default, not a fault.
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  /**
   * IT MUST NOT NAME A VARIABLE IT CANNOT SEE. `startWalkthroughArchive`
   * refuses for three different reasons and two of them leave the archive
   * switch very much on: a root folder naming the top level of the account, and
   * missing credentials. An earlier version asserted one hardcoded reason over
   * all of them, which sends whoever is debugging to the one thing they already
   * did correctly.
   *
   * RE-POINTED AT THE VARIABLES THAT NOW EXIST. This used to assert the absence
   * of `DROPBOX_VIDEO_FOLDER`, and that variable was deleted repo-wide by the
   * card that moved the walkthrough into the reports folder. A test asserting
   * that a string which can no longer appear does not appear is vacuous: it
   * would pass against an `announceState` that named every variable in the
   * process. The names below are the ones a wrong version would actually reach
   * for.
   */
  it.each([
    "WALKTHROUGH_ARCHIVE",
    "DROPBOX_ROOT_FOLDER",
    "DROPBOX_APP_KEY",
    "DROPBOX_REFRESH_TOKEN",
  ])("does not blame %s, which may well be set correctly", (variable) => {
    const log = spyLog();
    announceState(log, { videoFolder: null, hasPurger: false }, {});
    const said = JSON.stringify(log.info.mock.calls);
    expect(said).not.toContain(variable);
    expect(said).toContain("walkthrough archiving is off");
  });

  // A destination with no registered client is a half-wired deployment, not a
  // configuration choice: the archive boot sets both or neither. The pass
  // would return an idle result, which is indistinguishable from a quiet one.
  it("calls a destination with no client a fault, not an off switch", () => {
    const log = spyLog();
    announceState(
      log,
      { videoFolder: "/Site Visit Videos", hasPurger: false },
      {},
    );
    const said = messages(log.error).join(" ");
    expect(said).toContain("no Dropbox client was registered");
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("says it is rehearsing when configured but disarmed", () => {
    const log = spyLog();
    announceState(log, configured, { WALKTHROUGH_RETENTION_DAYS: "90" });
    const said = messages(log.warn).join(" ");
    expect(said).toContain("REHEARSING");
    expect(said).toContain("WALKTHROUGH_PURGE_DELETE=true");
    // It must not claim anything will be removed.
    expect(said).not.toContain("ARMED");
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      videoFolder: "/Site Visit Videos",
      retentionDays: 90,
    });
  });

  /**
   * WARN rather than INFO for the running states, matching the delivery
   * sweeper and the archiver, so the line survives a production log level.
   * "Will anything be removed from the client's Dropbox, and from where" is
   * what somebody reads first when a file goes missing.
   */
  it("says it is armed, and names the folder and the retention", () => {
    const log = spyLog();
    announceState(log, configured, {
      WALKTHROUGH_PURGE_DELETE: "true",
      WALKTHROUGH_RETENTION_DAYS: "365",
    });
    const said = messages(log.warn).join(" ");
    expect(said).toContain("ARMED");
    expect(said).toContain("REMOVED from the client's Dropbox");
    expect(said).not.toContain("REHEARSING");
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      videoFolder: "/Site Visit Videos",
      retentionDays: 365,
    });
  });

  /**
   * ARMED IS NOT THE SAME QUESTION AS "WILL IT DELETE". `purgeExpiredWalkthroughs`
   * refuses a retention below the floor and removes nothing, so announcing
   * "ARMED" over that value confirms a switch that did not take effect. The
   * boot line is only worth having if it agrees with the pass.
   */
  it("says armed but REFUSED when the retention is below the floor", () => {
    const log = spyLog();
    announceState(log, configured, {
      WALKTHROUGH_PURGE_DELETE: "true",
      WALKTHROUGH_RETENTION_DAYS: String(MIN_ARMED_RETENTION_DAYS - 1),
    });
    const said = messages(log.error).join(" ");
    expect(said).toContain("REFUSED");
    expect(said).toContain("nothing will be removed");
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error.mock.calls[0]![0]).toMatchObject({
      floor: MIN_ARMED_RETENTION_DAYS,
      retentionDays: MIN_ARMED_RETENTION_DAYS - 1,
    });
  });

  // The floor is a floor, not a window: the value AT it is accepted.
  it("says ARMED at the floor exactly", () => {
    const log = spyLog();
    announceState(log, configured, {
      WALKTHROUGH_PURGE_DELETE: "true",
      WALKTHROUGH_RETENTION_DAYS: String(MIN_ARMED_RETENTION_DAYS),
    });
    expect(messages(log.warn).join(" ")).toContain("ARMED");
    expect(log.error).not.toHaveBeenCalled();
  });

  /**
   * The value asked for travels with the line. `WALKTHROUGH_RETENTION_DAYS=30d`
   * silently becomes 365, finds nothing expired, and reports a clean pass; a
   * boot line reporting a bare 365 reads as though somebody chose it.
   */
  it("names a rejected retention value beside the one it fell back to", () => {
    const log = spyLog();
    announceState(log, configured, { WALKTHROUGH_RETENTION_DAYS: "30d" });
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      retentionDays: 365,
      rejected: "30d",
    });
  });

  it("carries no rejected field when the value was usable", () => {
    const log = spyLog();
    announceState(log, configured, { WALKTHROUGH_RETENTION_DAYS: "90" });
    expect(log.warn.mock.calls[0]![0]).not.toHaveProperty("rejected");
  });

  // The states are exclusive: exactly one line, every time.
  it.each([
    ["unconfigured", { videoFolder: null, hasPurger: false }, {}],
    ["half wired", { videoFolder: "/V", hasPurger: false }, {}],
    ["rehearsing", configured, {}],
    ["armed", configured, { WALKTHROUGH_PURGE_DELETE: "true" }],
    [
      "refused",
      configured,
      { WALKTHROUGH_PURGE_DELETE: "true", WALKTHROUGH_RETENTION_DAYS: "1" },
    ],
  ])("prints exactly one line when %s", (_why, state, env) => {
    const log = spyLog();
    announceState(log, state, env);
    const total =
      log.info.mock.calls.length +
      log.warn.mock.calls.length +
      log.error.mock.calls.length;
    expect(total).toBe(1);
  });

  it("fires at boot, before any pass runs", () => {
    const order: string[] = [];
    const log = {
      info: () => order.push("announced"),
      warn: () => order.push("announced"),
      error: () => {},
    } as unknown as ReturnType<typeof spyLog>;
    startWalkthroughPurge({
      run: async () => {
        order.push("ran");
        return result();
      },
      setIntervalFn: fakeTimer().setIntervalFn,
      log,
      env: {},
      readState: () => ({ videoFolder: null, hasPurger: false }),
    });
    expect(order).toEqual(["announced", "ran"]);
  });

  /**
   * THE ENVIRONMENT THE LINE READ IS THE ONE THE PASS RUNS AGAINST. They were
   * two different objects: the announcement took `deps.env` and the pass was
   * called with nothing, so it fell back to `process.env`. An injected
   * `WALKTHROUGH_PURGE_DELETE=true` then printed ARMED over a pass that
   * rehearsed, which is the exact disagreement this line exists to prevent.
   */
  it("runs the pass against the environment it announced", () => {
    const env = { WALKTHROUGH_PURGE_DELETE: "true" };
    const run = vi.fn(async () => result());
    startWalkthroughPurge({
      run,
      setIntervalFn: fakeTimer().setIntervalFn,
      log: spyLog(),
      env,
      readState: () => ({ videoFolder: "/V", hasPurger: true }),
    });
    expect(run).toHaveBeenCalledWith(env);
  });
});

/**
 * THE DEFAULT STATE READER, which every test above replaces.
 *
 * `readState` exists so the four states are testable, and injecting it in
 * every test left the production reader unexercised: replacing it with
 * `() => ({ videoFolder: null, hasPurger: false })` deletes the runtime half
 * of this feature, makes every configured deployment announce "off", and
 * leaves the whole suite green. That is the seam this repository keeps writing
 * up, so it gets driven in both directions through the real module state.
 */
describe("the default state reader", () => {
  afterEach(() => {
    setWalkthroughArchiveDestination(null);
    setWalkthroughPurger(null);
  });

  function boot(log: ReturnType<typeof spyLog>, env: NodeJS.ProcessEnv = {}) {
    startWalkthroughPurge({
      run: async () => result(),
      setIntervalFn: fakeTimer().setIntervalFn,
      log,
      env,
    });
  }

  it("reads the registered destination, so a configured boot says so", () => {
    setWalkthroughArchiveDestination({
      videoFolder: "/Site Visit Videos",
      upload: {} as never,
    });
    setWalkthroughPurger({} as unknown as WalkthroughPurger);
    const log = spyLog();
    boot(log, { WALKTHROUGH_PURGE_DELETE: "true" });
    const said = messages(log.warn).join(" ");
    expect(said).toContain("ARMED");
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      videoFolder: "/Site Visit Videos",
    });
  });

  it("reads the empty registry, so an unconfigured boot says off", () => {
    const log = spyLog();
    boot(log);
    expect(messages(log.info).join(" ")).toContain("retention is off");
  });

  // The purger half on its own: the destination is what names the folder, and
  // reading only one of the two registrations would report the wrong state.
  it("reads the purger registration too", () => {
    setWalkthroughArchiveDestination({
      videoFolder: "/Site Visit Videos",
      upload: {} as never,
    });
    const log = spyLog();
    boot(log);
    expect(messages(log.error).join(" ")).toContain(
      "no Dropbox client was registered",
    );
  });
});
