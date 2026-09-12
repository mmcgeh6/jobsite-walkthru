import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: how long a failed walkthrough survives, and
// therefore whether the retry control has anything to run. Both directions
// hurt, and they hurt differently. Retaining too little destroys an upload a
// project manager cannot recreate without driving back to the jobsite;
// retaining too much fills a 10GB disk with 500MB files and takes the whole
// service down, reports and health check together.

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "failed-video-"));
const priorDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempRoot;

const { enforceFailedVideoRetention, retentionBudget, selectRetainedVideos } =
  await import("./failed-video-retention");
const { FAILED_VIDEO_BUDGET_BYTES } = await import("./failed-video-retention");
const {
  refusedHoldBudget,
  selectHeldRefusedVideos,
  REFUSED_WALKTHROUGH_HOLD_BYTES,
  REFUSED_WALKTHROUGH_HOLD_MS,
} = await import("./failed-video-retention");
const { DISK_LOW_BYTES } = await import("./orphan-artifact-sweep");
type FailedVideoRow = import("./failed-video-retention").FailedVideoRow;
const { VIDEOS_DIR } = await import("./storage-paths");
const { REFUSED_WALKTHROUGH } = await import("./refused-walkthrough");

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

const MB = 1024 * 1024;

function at(iso: string): Date {
  return new Date(iso);
}

function candidate(
  name: string,
  iso: string,
  sizeBytes: number,
  refused = false,
  dismissed = false,
) {
  return { videoPath: name, failedAt: at(iso), sizeBytes, refused, dismissed };
}

describe("selectRetainedVideos", () => {
  /**
   * IDENTITIES AND ORDER, never a sum.
   *
   * `expect(total).toBeLessThanOrEqual(budget)` is the assertion this test
   * exists instead of, and it is hollow: it passes with the whole selector
   * deleted and an empty array returned, which is the exact failure that
   * destroys every project manager's walkthrough on the next sweep.
   */
  it("keeps the newest failures first, and says which", () => {
    const kept = selectRetainedVideos(
      [
        candidate("/oldest", "2026-08-29T09:00:00Z", 400 * MB),
        candidate("/newest", "2026-08-29T11:00:00Z", 400 * MB),
        candidate("/middle", "2026-08-29T10:00:00Z", 400 * MB),
      ],
      1000 * MB,
    );

    expect(kept).toEqual(["/newest", "/middle"]);
  });

  /**
   * THE ACCUMULATE RULE, and the reason it is not "stop at the first that does
   * not fit".
   *
   * Stopping would throw away every smaller, older walkthrough behind one large
   * one for no gain, since the budget is about bytes and a file that fits,
   * fits. The kept set is therefore NOT a prefix of the ordering, which is the
   * property this asserts and which an early-stopping selector fails.
   */
  it("skips one that does not fit and keeps a smaller, older one that does", () => {
    const kept = selectRetainedVideos(
      [
        candidate("/big", "2026-08-29T11:00:00Z", 900 * MB),
        candidate("/small", "2026-08-29T10:00:00Z", 50 * MB),
      ],
      500 * MB,
    );

    expect(kept).toEqual(["/small"]);
  });

  /**
   * A tie on the instant is real: two rows can carry the same `updated_at`.
   * Without the path tie-break the answer depends on the order the database
   * happened to return, which is a test that passes until the day it does not.
   */
  it("breaks a tie on the path, so the answer does not depend on row order", () => {
    const same = "2026-08-29T10:00:00Z";
    const forwards = selectRetainedVideos(
      [candidate("/b", same, 400 * MB), candidate("/a", same, 400 * MB)],
      500 * MB,
    );
    const backwards = selectRetainedVideos(
      [candidate("/a", same, 400 * MB), candidate("/b", same, 400 * MB)],
      500 * MB,
    );

    expect(forwards).toEqual(["/a"]);
    expect(backwards).toEqual(["/a"]);
  });

  /**
   * THE BOUNDARY IS INCLUSIVE, and no other fixture lands on it.
   *
   * Every size case in this file has slack, so `>` written as `>=` survives all
   * of them. Under `>=` a walkthrough that exactly fills the remaining budget
   * is evicted, which contradicts the selector's own sentence that a file that
   * fits, fits.
   */
  it("keeps a file that exactly fills the budget", () => {
    // TWO candidates, and one is not a stylistic choice: with a single one the
    // newest-survives floor puts back the file `>=` just rejected, so the
    // mutation is masked by a rule three lines below it. Measured, as a
    // survivor of the battery. With two that exactly fill the budget together,
    // `>=` keeps only the first and the floor never fires.
    expect(
      selectRetainedVideos(
        [
          candidate("/newer", "2026-08-29T11:00:00Z", 250 * MB),
          candidate("/older", "2026-08-29T10:00:00Z", 250 * MB),
        ],
        500 * MB,
      ),
    ).toEqual(["/newer", "/older"]);
  });

  /**
   * A BUDGET OF ZERO KEEPS THE NEWEST FAILURE ANYWAY, and this floor is the
   * difference between a budget and a purge.
   *
   * The clamp reaches zero whenever free space is under the reserve and the
   * failed population is small, which two simultaneous uploads on a 10GB volume
   * produce. Without the floor the pass then evicts EVERY failed walkthrough in
   * the product in one go, seconds after the panel offered each of their
   * owners a Retry, and it does not even fix the cause: the pressure came from
   * the live uploads, not from these files.
   */
  it("keeps the newest failure even when the budget is zero", () => {
    expect(
      selectRetainedVideos(
        [
          candidate("/older", "2026-08-29T09:00:00Z", 500 * MB),
          candidate("/newest", "2026-08-29T11:00:00Z", 500 * MB),
        ],
        0,
      ),
    ).toEqual(["/newest"]);
  });

  /** And the floor is a floor, not a bypass: nothing to keep keeps nothing. */
  it("keeps nothing when there is nothing to keep", () => {
    expect(selectRetainedVideos([], 0)).toEqual([]);
  });

  /**
   * A REFUSED WALKTHROUGH IS NEVER RETAINED, however new it is.
   *
   * The provider read those exact bytes and said no, so the retry control is
   * already withheld: nothing left in the product will ever open the file
   * again. Holding it puts a walkthrough nobody can act on at the front of an
   * eviction rank ordered newest first, where it displaces the ones somebody
   * still can.
   */
  it("never retains a refused walkthrough, even the newest one", () => {
    const kept = selectRetainedVideos(
      [
        candidate("/refused", "2026-08-29T11:00:00Z", 100 * MB, true),
        candidate("/retryable", "2026-08-29T09:00:00Z", 100 * MB),
      ],
      1000 * MB,
    );

    expect(kept).toEqual(["/retryable"]);
  });

  /**
   * AND IT SPENDS NOTHING, which the case above cannot tell apart from a
   * refusal dropped at the push.
   *
   * TWO RETRYABLE FILES BEHIND THE REFUSED ONE, and the count is the point.
   * With one, a selector that spends the refused file's bytes and then drops
   * it leaves nothing retained, the zero-budget floor puts the retryable file
   * back, and this test passes against the very thing it claims to kill.
   * Measured. With two, the over-spend evicts the second, the floor never
   * fires, and the arithmetic is what the assertion reads.
   */
  it("does not let a refused walkthrough evict a retryable one", () => {
    const kept = selectRetainedVideos(
      [
        candidate("/refused", "2026-08-29T12:00:00Z", 400 * MB, true),
        candidate("/newer", "2026-08-29T11:00:00Z", 400 * MB),
        candidate("/older", "2026-08-29T10:00:00Z", 400 * MB),
      ],
      800 * MB,
    );

    expect(kept).toEqual(["/newer", "/older"]);
  });

  /**
   * THE FLOOR PICKS THE NEWEST RETRYABLE, not the head of the ordering with
   * the refusal rule bolted on afterwards.
   *
   * At a budget of zero the floor is the only thing keeping anything at all,
   * so a floor reaching for `ordered[0]` hands back the one file nobody can
   * use and deletes the one somebody is pressing Retry on right now.
   */
  it("falls back to the newest retryable failure when the budget is zero", () => {
    expect(
      selectRetainedVideos(
        [
          candidate("/refused", "2026-08-29T11:00:00Z", 500 * MB, true),
          candidate("/retryable", "2026-08-29T09:00:00Z", 500 * MB),
        ],
        0,
      ),
    ).toEqual(["/retryable"]);
  });

  /** And with nothing retryable to floor to, the floor keeps nothing. */
  it("keeps nothing at a budget of zero when every failure is refused", () => {
    expect(
      selectRetainedVideos(
        [candidate("/refused", "2026-08-29T11:00:00Z", 500 * MB, true)],
        0,
      ),
    ).toEqual([]);
  });
});

describe("retentionBudget", () => {
  /**
   * THREE POINTS, because a clamp described as "retain less when the disk is
   * low" is not something an assertion can distinguish from any arbitrary
   * number. The formula is the contract: what may be spent is the free space
   * there would be if every failed walkthrough went, less the reserve, capped
   * at the nominal budget.
   */
  it("spends the nominal budget when the disk has room", () => {
    expect(retentionBudget(0, 6 * 1024 * MB)).toBe(FAILED_VIDEO_BUDGET_BYTES);
  });

  it("shrinks to what is left above the reserve when the disk is tight", () => {
    // Nothing free, and 1.5GiB of failed walkthroughs already on disk: deleting
    // all of them would leave 1.5GiB, and the reserve takes 1GiB of that.
    const totalFailed = 1536 * MB;
    expect(retentionBudget(totalFailed, 0)).toBe(totalFailed - DISK_LOW_BYTES);
  });

  it("floors at zero rather than asking for a negative amount", () => {
    expect(retentionBudget(0, 0)).toBe(0);
  });

  /**
   * THE ONE ASYMMETRIC CASE. `diskUsage` answers null rather than throwing, so
   * a null means we do not know. Guessing low deletes a walkthrough on no
   * evidence; guessing high holds at most the nominal budget, which is the
   * bound this module exists to enforce and is safe on its own.
   */
  it("falls back to the nominal budget when free space cannot be read", () => {
    expect(retentionBudget(0, null)).toBe(FAILED_VIDEO_BUDGET_BYTES);
  });
});

describe("the statement retention judges rows with", () => {
  /**
   * PINNED WHOLE, because every fake in this repository is blind to it.
   *
   * The projection decides the eviction rank: `updatedAt` is failure time and
   * `createdAt` is upload time, and swapping them keeps every test in the
   * repository green while the newest FAILURE stops being the one that
   * survives. The ordering and the predicate matter for the same reason. This
   * needs no database.
   */
  it("selects the failed rows' path and failure time, newest first", async () => {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const { failedVideoRowsQuery } = await import("./failed-video-retention");

    const { sql: text, params } = new PgDialect().sqlToQuery(
      failedVideoRowsQuery().getSQL(),
    );

    expect(text).toBe(
      'select "video_path", "updated_at", "error", "dismissed_at" from "report_jobs" where "report_jobs"."status" = $1 order by "report_jobs"."updated_at" desc',
    );
    expect(params).toEqual(["failed"]);
  });
});

describe("selectRetainedVideos, after a dismissal", () => {
  /**
   * DROPPED AHEAD OF THE ARITHMETIC, the same way a refusal is.
   *
   * A dismissed walkthrough that merely ranked last would still hold its slot
   * whenever the disk was roomy, which is most of the time, so a file nobody
   * can retry would outlive one somebody can. Removing it from the population
   * answers that and the eviction at once.
   */
  it("drops a dismissed walkthrough from the retryable population", () => {
    const live = candidate("/v/live.mov", "2026-08-29T09:00:00Z", 100);
    const dismissed = candidate(
      "/v/dismissed.mov",
      "2026-08-29T11:00:00Z",
      100,
      false,
      true,
    );

    // Budget is roomy: both fit, so the only thing that can exclude one is the
    // dismissal rather than the bytes.
    expect(selectRetainedVideos([live, dismissed], 10_000)).toEqual([
      "/v/live.mov",
    ]);
  });

  /**
   * AND THE FLOOR DOES NOT RESURRECT IT. The floor exists so the newest
   * RETRYABLE failure survives a budget of zero, because the panel offers a
   * Retry beside it. A dismissed row has no panel, so a floor that reached for
   * it would keep footage nobody can act on while the disk fills.
   */
  it("does not fall back to a dismissed walkthrough at a budget of zero", () => {
    const dismissed = candidate(
      "/v/only-dismissed.mov",
      "2026-08-29T11:00:00Z",
      100,
      false,
      true,
    );

    expect(selectRetainedVideos([dismissed], 0)).toEqual([]);
  });
});

describe("selectHeldRefusedVideos, after a dismissal", () => {
  /**
   * THE DISMISSAL MUST NOT MOVE THE REFUSAL IN THIS RANK.
   *
   * An earlier version of this file ranked a dismissed refusal last, which
   * reads well: nothing renders a Retry beside it, so keeping the one still on
   * screen looks like the better spend. The hold is a gibibyte against a 500MB
   * ceiling, so this population is two files wide in the worst case, and in
   * exactly that case the key decided: the dismissed one lost a slot it would
   * otherwise have held and was unlinked hours into a seven day hold. That is
   * a dismissal shortening a hold, which is the one thing this change exists
   * to prevent.
   *
   * The dismissed one is NEWER here, so a version carrying that key picks the
   * live one and this fails.
   */
  it("holds the newer refusal whether or not it was dismissed", () => {
    const dismissed = candidate(
      "/v/dismissed-refusal.mov",
      "2026-08-29T12:00:00Z",
      100,
      true,
      true,
    );
    const live = candidate(
      "/v/live-refusal.mov",
      "2026-08-29T09:00:00Z",
      100,
      true,
    );

    // Room for exactly one.
    expect(
      selectHeldRefusedVideos(
        [dismissed, live],
        at("2026-08-30T00:00:00Z"),
        100,
      ),
    ).toEqual(["/v/dismissed-refusal.mov"]);

    // And the same population with nothing dismissed picks the same file, so
    // the dismissal is provably not what decided it.
    const undismissed = candidate(
      "/v/dismissed-refusal.mov",
      "2026-08-29T12:00:00Z",
      100,
      true,
    );
    expect(
      selectHeldRefusedVideos(
        [undismissed, live],
        at("2026-08-30T00:00:00Z"),
        100,
      ),
    ).toEqual(["/v/dismissed-refusal.mov"]);
  });

  /** And a dismissed refusal is still HELD when there is room for it. */
  it("still holds a dismissed refusal when the budget has room", () => {
    const dismissed = candidate(
      "/v/dismissed-refusal.mov",
      "2026-08-29T12:00:00Z",
      100,
      true,
      true,
    );

    expect(
      selectHeldRefusedVideos([dismissed], at("2026-08-30T00:00:00Z"), 10_000),
    ).toEqual(["/v/dismissed-refusal.mov"]);
  });
});

describe("enforceFailedVideoRetention", () => {
  let videos: string[];

  beforeEach(() => {
    fs.rmSync(VIDEOS_DIR, { recursive: true, force: true });
    fs.mkdirSync(VIDEOS_DIR, { recursive: true });
    videos = [];
  });

  function video(name: string, bytes: number): string {
    const full = path.join(VIDEOS_DIR, name);
    fs.writeFileSync(full, Buffer.alloc(bytes, 1));
    videos.push(full);
    return full;
  }

  it("unlinks what is past the budget and keeps what is not", async () => {
    const newest = video("newest.mov", 600);
    const oldest = video("oldest.mov", 600);

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: newest,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
        {
          videoPath: oldest,
          failedAt: at("2026-08-29T09:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      // Chosen so the budget lands at 1000 bytes: 1200 of failed walkthroughs
      // plus this much free, less the reserve. One 600 byte file fits and the
      // second does not, which is the boundary this test is about.
      freeBytes: async () => DISK_LOW_BYTES - 200,
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.removed).toBe(1);
    expect([...outcome.retained]).toEqual([newest]);
    expect(fs.existsSync(newest)).toBe(true);
    expect(fs.existsSync(oldest)).toBe(false);
  });

  /**
   * CONTAINMENT, and it is not paranoia about a value this product writes.
   *
   * The sweep this sits beside gets containment for free by enumerating a
   * directory. Reading a database column instead gives that property up unless
   * it is asked for, and `video_path` is unrestricted text on rows that can be
   * as old as this product. The refusal is also the safe direction: a path we
   * will not judge is a file we will not delete.
   */
  it("refuses a path outside the video directory instead of unlinking it", async () => {
    const outside = path.join(tempRoot, "not-a-walkthrough.mov");
    fs.writeFileSync(outside, "x");
    const warn = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: outside,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => 0,
      log: { warn, info: vi.fn() },
    });

    expect(fs.existsSync(outside)).toBe(true);
    expect(outcome.removed).toBe(0);
    // PROTECTED, not merely skipped, and the neighbouring test says why: the
    // sweep deletes what this does not return, so omitting a path it refused to
    // judge would be the delete it just declined to make.
    expect(outcome.retained.has(outside)).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  /**
   * A RELOCATED PATH IS REFUSED TOO, and this is the case a containment check
   * that only asks about `outside` lets straight through.
   *
   * `containedIn` answers with four kinds, and this is the one between the two
   * obvious ones: a path whose LEXICAL position inside the video directory and
   * whose REAL position differ, which is a symlinked directory component. It
   * passes every containment test that compares strings, and unlinking it
   * removes bytes this module never judged. The test above, with a path plainly
   * outside the tree, passes against a guard that only refuses `outside`; this
   * one is what closes the gap between them.
   */
  it("refuses a path that resolves somewhere else inside the tree", async () => {
    const real = path.join(VIDEOS_DIR, "real");
    fs.mkdirSync(real, { recursive: true });
    const victim = path.join(real, "someone-elses.mov");
    fs.writeFileSync(victim, "x");
    // A directory link inside the tree: lexically `<videos>/link/...`, really
    // `<videos>/real/...`.
    fs.symlinkSync(real, path.join(VIDEOS_DIR, "link"));
    const throughLink = path.join(VIDEOS_DIR, "link", "someone-elses.mov");
    const warn = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: throughLink,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => 0,
      log: { warn, info: vi.fn() },
    });

    expect(fs.existsSync(victim)).toBe(true);
    expect(outcome.removed).toBe(0);
    expect(warn).toHaveBeenCalled();
  });

  /**
   * A PASS THAT CANNOT READ WHAT IT PROTECTS DELETES NOTHING, and it says so by
   * throwing rather than by returning an empty answer.
   *
   * An empty keep set is permission to delete everything. The two callers each
   * need this to be a throw: the sweep lets it abort the pass, and the runner
   * catches it so a cleanup failure cannot stall the queue.
   */
  it("throws rather than reporting nothing to retain when the read fails", async () => {
    const kept = video("still-here.mov", 10);

    await expect(
      enforceFailedVideoRetention({
        readFailedVideos: async () => {
          throw new Error("database is gone");
        },
      }),
    ).rejects.toThrow("database is gone");

    expect(fs.existsSync(kept)).toBe(true);
  });

  /**
   * A row whose file has already gone is not a candidate rather than an error.
   * It occupies no bytes, so counting it would shrink the budget for the files
   * that do exist, and there is nothing to unlink.
   */
  it("ignores a failed row whose walkthrough is already gone", async () => {
    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: path.join(VIDEOS_DIR, "never-existed.mov"),
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => DISK_LOW_BYTES,
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.removed).toBe(0);
    expect(outcome.retained.size).toBe(0);
  });

  /**
   * GONE AND COULD-NOT-ASK ARE OPPOSITE ANSWERS, and this is the pair that
   * proves the module tells them apart.
   *
   * The test above is the "gone" half. This is the other: a stat that fails for
   * any reason but ENOENT is a measurement we do not have, on a file the
   * sweep's own stat may read successfully moments later. Dropping it from the
   * candidate list also drops it from the keep set, and omission from the keep
   * set is a DELETE ORDER, so a transient EMFILE during an ffmpeg burst would
   * become a deleted walkthrough with a log line saying it was protected.
   */
  it("protects a walkthrough it could not measure, rather than dropping it", async () => {
    const unreadable = video("unreadable.mov", 10);
    const warn = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: unreadable,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      statBytes: async () => ({
        kind: "unreadable" as const,
        err: new Error("EMFILE"),
      }),
      freeBytes: async () => 0,
      log: { warn, info: vi.fn() },
    });

    expect(outcome.retained.has(unreadable)).toBe(true);
    expect(outcome.removed).toBe(0);
    expect(fs.existsSync(unreadable)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ videoPath: unreadable }),
      expect.stringContaining("could not measure"),
    );
  });

  /**
   * A path this pass will not judge is PROTECTED, not merely skipped.
   *
   * `containedIn` answers `outside` both for a genuinely foreign path and for
   * any non-ENOENT realpath failure on a path that really is inside. The second
   * is a file the sweep enumerates, so leaving it out of the keep set deletes
   * it. This asserts the refusal reaches the keep set, which is the half that
   * decides whether the file survives.
   */
  it("puts a path it refuses to judge into the keep set", async () => {
    const outside = path.join(tempRoot, "foreign.mov");
    fs.writeFileSync(outside, "x");

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: outside,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => 0,
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.retained.has(outside)).toBe(true);
  });

  /**
   * THE NULL READING IS WIRED, which `retentionBudget(0, null)` does not prove.
   *
   * That unit test pins the arithmetic; nothing checked that a null out of
   * `diskUsage` reaches it. Mutating the default reader's `?? null` to `?? 0`
   * changes behaviour only when statfs fails, which no other test provokes, so
   * it survives the whole repository while inverting the one asymmetry this
   * module argues for at length: an unknown disk would then retain nothing.
   */
  it("retains everything when the disk cannot be measured at all", async () => {
    vi.resetModules();
    vi.doMock("./orphan-artifact-sweep-boot", () => ({
      diskUsage: async () => null,
    }));
    const { enforceFailedVideoRetention: withBlindDisk } =
      await import("./failed-video-retention");
    const first = video("blind-one.mov", 10);
    const second = video("blind-two.mov", 10);

    const outcome = await withBlindDisk({
      readFailedVideos: async () => [
        {
          videoPath: first,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
        {
          videoPath: second,
          failedAt: at("2026-08-29T09:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.removed).toBe(0);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(true);

    vi.doUnmock("./orphan-artifact-sweep-boot");
    vi.resetModules();
  });

  /**
   * An unlink that fails is logged and counted as not removed, not thrown. One
   * file the operating system would not let go of must not stop the pass from
   * reclaiming the rest, which is the whole reason the budget is a bound.
   */
  it("carries on when one unlink fails", async () => {
    const stubborn = video("stubborn.mov", 600);
    const ordinary = video("ordinary.mov", 600);
    const warn = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      // The stubborn one is the OLDER, so the newest-survives floor keeps the
      // other and the stubborn one is the file this pass tries and fails to
      // remove, which is what the assertions below are about.
      readFailedVideos: async () => [
        {
          videoPath: stubborn,
          failedAt: at("2026-08-29T08:00:00Z"),
          error: null,
          dismissedAt: null,
        },
        {
          videoPath: ordinary,
          failedAt: at("2026-08-29T09:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      unlink: async (p) => {
        if (p === stubborn) throw new Error("EBUSY");
        fs.unlinkSync(p);
      },
      freeBytes: async () => 0,
      log: { warn, info: vi.fn() },
    });

    expect(outcome.removed).toBe(0);
    expect(fs.existsSync(ordinary)).toBe(true);
    // The file's OWN warn line, not just any warn. `removed` is 1 here, so the
    // pass also logs its summary ("removed N ... past the retention budget"),
    // and a bare toHaveBeenCalled is answered by that one: deleting the
    // per-file line in the catch, which is the only record that a specific
    // walkthrough could not be freed, left this green.
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ videoPath: stubborn }),
      expect.stringContaining("could not remove"),
    );
    expect(fs.existsSync(stubborn)).toBe(true);
  });

  /**
   * THE BUDGET IS FOR THE WALKTHROUGHS THAT CAN STILL BE RETRIED.
   *
   * Three 400 byte failures against a budget of 800. Ordered newest first with
   * no notion of a refusal, the refused one takes half the budget and one of
   * the two uploads a project manager can still act on is deleted to pay for
   * it. This is the card's defect, at the level the caller sees it.
   */
  it("removes the refused walkthrough rather than a retryable one", async () => {
    const refused = video("refused.mov", 400);
    const newer = video("newer.mov", 400);
    const older = video("older.mov", 400);
    const warn = vi.fn();
    const info = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: refused,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: null,
        },
        {
          videoPath: newer,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: "Something went wrong while building this report.",
          dismissedAt: null,
        },
        {
          videoPath: older,
          failedAt: at("2026-08-29T10:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      // 1200 bytes of failed walkthroughs plus this much free, less the
      // reserve, is a budget of 800. The refused file's bytes stay in that sum
      // deliberately: this pass is about to free them, so excluding them would
      // shrink the budget and evict a retryable file for space that is coming.
      freeBytes: async () => DISK_LOW_BYTES - 400,
      log: { warn, info },
    });

    expect(outcome.removed).toBe(1);
    expect(outcome.removedRefused).toBe(1);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ videoPath: refused, refused: true }),
      expect.stringContaining("removed a failed job's walkthrough"),
    );
    expect(fs.existsSync(refused)).toBe(false);
    expect(fs.existsSync(newer)).toBe(true);
    expect(fs.existsSync(older)).toBe(true);
    // The summary line says which rule removed the file. The single line this
    // replaces named the budget for every removal, so an operator reading it
    // saw a disk-pressure eviction where a refusal had been cleared up.
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ removedRefused: 1 }),
      expect.stringContaining("cannot be retried"),
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("past the retention budget"),
    );
  });

  /**
   * BOTH KINDS OF REMOVAL IN ONE PASS, which is the only shape that pins
   * either counter.
   *
   * Every other case here removes files of a single kind, so `removed` and
   * `removedRefused` are equal and a counter that ignores `refused` entirely
   * survives. So does a budget line that reports the total instead of its own
   * share, which is the false attribution the split exists to remove.
   *
   * THE TWO COUNTS ARE UNEQUAL, two against one, and that is not spare
   * fixture. With one of each, a budget line reporting `removedRefused` is
   * arithmetically identical to one reporting the budget's own share, so it
   * would say zero budget removals for a pure eviction and nothing here would
   * notice. Measured.
   */
  it("counts and reports the two kinds of removal separately", async () => {
    const refused = video("mixed-refused.mov", 400);
    const newest = video("mixed-newest.mov", 400);
    const newer = video("mixed-newer.mov", 400);
    const older = video("mixed-older.mov", 400);
    const warn = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: refused,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: null,
        },
        {
          videoPath: newest,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
        {
          videoPath: newer,
          failedAt: at("2026-08-29T10:00:00Z"),
          error: null,
          dismissedAt: null,
        },
        {
          videoPath: older,
          failedAt: at("2026-08-29T09:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      // A budget of 400: one retryable file fits, the other two are evicted for
      // space, and the refused one goes by the rule rather than the arithmetic.
      freeBytes: async () => DISK_LOW_BYTES - 1200,
      log: { warn, info: vi.fn() },
    });

    expect(outcome.removed).toBe(3);
    expect(outcome.removedRefused).toBe(1);
    expect(fs.existsSync(refused)).toBe(false);
    expect(fs.existsSync(newest)).toBe(true);
    expect(fs.existsSync(newer)).toBe(false);
    expect(fs.existsSync(older)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ removedRefused: 1 }),
      expect.stringContaining("cannot be retried"),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ removedForBudget: 2 }),
      expect.stringContaining("past the retention budget"),
    );
  });

  /**
   * PROTECTION OUTRANKS THE REFUSAL RULE, and it has to be asserted on the
   * keep set rather than on the absence of an unlink.
   *
   * A row this pass could not measure is a row it did not judge, and omission
   * from `retained` is a delete order the video sweep carries out seconds
   * later. `removed` staying at zero describes the `gone` branch just as well,
   * so it proves nothing on its own.
   */
  it("protects a refused walkthrough it could not measure", async () => {
    const unreadable = video("refused-unreadable.mov", 10);

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: unreadable,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: null,
        },
      ],
      statBytes: async () => ({
        kind: "unreadable" as const,
        err: new Error("EMFILE"),
      }),
      freeBytes: async () => 0,
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.retained.has(unreadable)).toBe(true);
    expect(fs.existsSync(unreadable)).toBe(true);
  });

  /** The same where containment answers first: unjudged beats refused. */
  it("protects a refused walkthrough whose path it will not judge", async () => {
    const outside = path.join(tempRoot, "refused-foreign.mov");
    fs.writeFileSync(outside, "x");

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: outside,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => 0,
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.retained.has(outside)).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
  });
  /**
   * THE HOLD, end to end, and the fixture is built so the budget binds exactly.
   *
   * 800 bytes of failed walkthroughs plus a free reading of exactly the
   * reserve: retention may spend 800, keeps the 400 byte retryable file, and
   * the hold is then credited with what retention actually kept rather than
   * with the nominal retryable budget. That leaves the hold 400, which is the
   * refused file to the byte. A hold that reserved `FAILED_VIDEO_BUDGET_BYTES`
   * instead would compute zero here and delete the recording, which is the
   * shape this whole card is about.
   */
  it("holds a refusal from inside the window instead of unlinking it", async () => {
    const refused = video("held-refused.mov", 400);
    const retryable = video("held-retryable.mov", 400);
    const info = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: refused,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: null,
        },
        {
          videoPath: retryable,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => DISK_LOW_BYTES,
      now: () => at("2026-08-30T12:00:00Z"),
      log: { warn: vi.fn(), info },
    });

    expect(outcome.removed).toBe(0);
    expect(outcome.removedRefused).toBe(0);
    expect(outcome.retained.has(refused)).toBe(true);
    expect(fs.existsSync(refused)).toBe(true);
    expect(fs.existsSync(retryable)).toBe(true);
  });

  /**
   * THE DISMISSAL, which is what this card is about.
   *
   * Dismissing a refusal used to remove the job row, and the job row is the
   * only thing in the product that names the file. So the walkthrough stopped
   * being a candidate here, fell out of the keep set the video sweep takes from
   * this pass, and was unlinked one hour later: a seven day hold cut to one
   * hour by a button whose whole job is to clear a panel.
   *
   * SAME FIXTURE AS THE HOLD TEST ABOVE, one field different, because that is
   * the only honest way to show the dismissal is what moved. The budget still
   * binds to the byte, so a version that quietly stopped crediting the hold
   * would fail here too.
   */
  it("holds a refusal that was dismissed, for the rest of its window", async () => {
    const refused = video("dismissed-refused.mov", 400);
    const retryable = video("dismissed-hold-retryable.mov", 400);

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: refused,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: at("2026-08-29T12:05:00Z"),
        },
        {
          videoPath: retryable,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => DISK_LOW_BYTES,
      now: () => at("2026-08-30T12:00:00Z"),
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.retained.has(refused)).toBe(true);
    expect(fs.existsSync(refused)).toBe(true);
  });

  /**
   * A PURGED DISMISSED REFUSAL IS COUNTED AS THE REFUSAL IT IS.
   *
   * The two arms of the counter are ordered, and swapping them passes every
   * other test in this file: the sum still balances, so the budget warning
   * stays suppressed, and the only visible difference is an operator being
   * told a project manager cleared a walkthrough the seven day window actually
   * expired on.
   */
  it("counts a purged dismissed refusal as a refusal, not as a dismissal", async () => {
    const refused = video("expired-dismissed-refusal.mov", 400);

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: refused,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: at("2026-08-29T12:05:00Z"),
        },
      ],
      freeBytes: async () => DISK_LOW_BYTES,
      // One second past the seven day window, so the hold no longer covers it.
      now: () => at("2026-09-05T12:00:01Z"),
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(fs.existsSync(refused)).toBe(false);
    expect(outcome.removedRefused).toBe(1);
    expect(outcome.removedDismissed).toBe(0);
  });

  /**
   * A ROW THAT ARRIVES WITHOUT THE COLUMN IS NOT DISMISSED.
   *
   * The cast is the test: it stands in for a projection that stops selecting
   * `dismissed_at`, which the compiler cannot catch once the value crosses the
   * driver. Under a strict `!== null` the missing value reads as dismissed,
   * every failed walkthrough leaves the retryable population, `ordered` is
   * empty so the floor cannot save one either, and this pass unlinks the lot.
   */
  it("keeps a walkthrough whose row carries no dismissal at all", async () => {
    const live = video("no-dismissed-column.mov", 400);

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: live,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: null,
        } as unknown as FailedVideoRow,
      ],
      freeBytes: async () => DISK_LOW_BYTES,
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.retained.has(live)).toBe(true);
    expect(fs.existsSync(live)).toBe(true);
  });

  /**
   * AND THE DISMISSAL STILL ENDS A RETRYABLE WALKTHROUGH, which is today's
   * behaviour and must not become hoarding.
   *
   * Nothing renders a Retry once the panel is gone, so a dismissed retryable
   * file is footage nobody can act on. Keeping it would put it in competition
   * for the 2GiB budget that walkthroughs somebody CAN retry depend on, and it
   * would evict them by failure time without anyone choosing that. The hold
   * exists for refusals because a refusal can be wrong; a dismissal cannot.
   *
   * The disk here is roomy, so nothing is under pressure and the only reason
   * this file goes is the dismissal itself.
   */
  it("still ends a retryable walkthrough that was dismissed", async () => {
    const dismissed = video("dismissed-retryable.mov", 400);
    const kept = video("live-retryable.mov", 400);
    const warn = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: dismissed,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: null,
          dismissedAt: at("2026-08-29T12:05:00Z"),
        },
        {
          videoPath: kept,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      // Roomy on purpose. Nothing here is under disk pressure, so the ONLY
      // thing that can remove a file in this fixture is the dismissal.
      freeBytes: async () => FAILED_VIDEO_BUDGET_BYTES,
      now: () => at("2026-08-30T12:00:00Z"),
      log: { warn, info: vi.fn() },
    });

    expect(outcome.retained.has(dismissed)).toBe(false);
    expect(fs.existsSync(dismissed)).toBe(false);
    expect(outcome.removedDismissed).toBe(1);
    // The pair, so this cannot pass by the pass having deleted everything.
    expect(outcome.retained.has(kept)).toBe(true);
    expect(fs.existsSync(kept)).toBe(true);

    // AND IT DOES NOT BLAME THE DISK. The budget line is what an operator reads
    // when a walkthrough disappears, and saying "past the retention budget"
    // about a file somebody chose to clear sends them to look at a disk that
    // was never involved.
    const budgetLine = warn.mock.calls.find((c) =>
      String(c[1]).includes("past the retention budget"),
    );
    expect(budgetLine).toBeUndefined();
  });

  /**
   * A DISMISSED WALKTHROUGH'S BYTES STILL COUNT, and this fixture is the reason
   * that sentence is in the source rather than left to taste.
   *
   * `totalFailedBytes` means "the free space there would be if every failed
   * walkthrough were deleted", and this pass is about to delete the dismissed
   * one, so its bytes are genuinely reclaimable and belong in the total.
   * Leaving them out shrinks both budgets, and the one that runs out first is
   * the hold, which is the thing this whole card exists to protect.
   *
   * Sized so the difference is the verdict rather than a margin. 900 measured
   * against a free reading of the reserve less 300 gives a retryable budget of
   * 600: the live 400 is kept, and the hold is then credited 900 - 300 - 400 =
   * 200, which fits the 100 byte refusal. Drop the dismissed 400 from the total
   * and the retryable budget is 200, the live file no longer fits and survives
   * only on the floor, and the hold computes 100 - 400 clamped to zero, so the
   * refusal is destroyed.
   */
  it("counts a dismissed walkthrough's bytes when it sizes the hold", async () => {
    const dismissed = video("budget-dismissed.mov", 400);
    const live = video("budget-live.mov", 400);
    const refused = video("budget-refused.mov", 100);

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: dismissed,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: null,
          dismissedAt: at("2026-08-29T12:05:00Z"),
        },
        {
          videoPath: live,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
        {
          videoPath: refused,
          failedAt: at("2026-08-29T10:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => DISK_LOW_BYTES - 300,
      now: () => at("2026-08-30T12:00:00Z"),
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(fs.existsSync(refused)).toBe(true);
    expect(outcome.retained.has(refused)).toBe(true);
    expect(fs.existsSync(live)).toBe(true);
    // The dismissed one is what paid for that, and it still goes.
    expect(fs.existsSync(dismissed)).toBe(false);
  });

  /**
   * THE PURGE, which is the other half and the reason the hold is a hold
   * rather than an exemption. Same fixture, same disk, only the clock moves.
   */
  it("purges a refusal once the hold has run out, and names the file", async () => {
    const refused = video("expired-refused.mov", 400);
    const retryable = video("expired-retryable.mov", 400);
    const info = vi.fn();

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: refused,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: null,
        },
        {
          videoPath: retryable,
          failedAt: at("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => DISK_LOW_BYTES,
      now: () => at("2026-09-06T12:00:01Z"),
      log: { warn: vi.fn(), info },
    });

    expect(outcome.removed).toBe(1);
    expect(outcome.removedRefused).toBe(1);
    expect(fs.existsSync(refused)).toBe(false);
    expect(fs.existsSync(retryable)).toBe(true);
    // NAMED. The counts cannot answer which piece of irreplaceable footage
    // went once a classification turns out to have been wrong.
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ videoPath: refused, refused: true }),
      expect.stringContaining("removed a failed job's walkthrough"),
    );
  });

  /**
   * THE HOLD IS BOUNDED BY BYTES AS WELL AS BY TIME, and without this the fix
   * introduces the failure the module was built to prevent: seven days of
   * refusals beyond every reclaim path on a 10GB disk.
   *
   * Nothing free and nothing retryable, so the hold may spend the failed bytes
   * less the reserve, which is zero. The refusal is inside its window and is
   * deleted anyway.
   */
  it("purges a refusal inside its window when the disk has nothing to spare", async () => {
    const refused = video("squeezed-refused.mov", 400);

    const outcome = await enforceFailedVideoRetention({
      readFailedVideos: async () => [
        {
          videoPath: refused,
          failedAt: at("2026-08-29T12:00:00Z"),
          error: REFUSED_WALKTHROUGH,
          dismissedAt: null,
        },
      ],
      freeBytes: async () => 0,
      now: () => at("2026-08-30T12:00:00Z"),
      log: { warn: vi.fn(), info: vi.fn() },
    });

    expect(outcome.removedRefused).toBe(1);
    expect(fs.existsSync(refused)).toBe(false);
  });
});

describe("refusedHoldBudget", () => {
  /**
   * THE SAME CONTRACT SHAPE AS `retentionBudget`, with one term added, and the
   * added term is the whole point. The hold is decided LAST, from what the
   * retryable population actually kept, not from the nominal retryable budget.
   *
   * Reserving the nominal 2GiB instead makes the expression non-zero only when
   * held bytes plus free space exceed 3GiB, and steady-state free space on this
   * volume is well under that. The hold would then be inert in exactly the
   * state it exists for, and every assertion about the pure function would
   * still pass.
   */
  it("spends the nominal hold when the disk has room", () => {
    expect(refusedHoldBudget(0, 6 * 1024 * MB, 0)).toBe(
      REFUSED_WALKTHROUGH_HOLD_BYTES,
    );
  });

  it("shrinks to what is left above the reserve when the disk is tight", () => {
    const totalFailed = 1536 * MB;
    expect(refusedHoldBudget(totalFailed, 0, 0)).toBe(
      totalFailed - DISK_LOW_BYTES,
    );
  });

  it("credits what retention kept, byte for byte", () => {
    const totalFailed = 1536 * MB;
    const kept = 200 * MB;
    expect(refusedHoldBudget(totalFailed, 0, kept)).toBe(
      totalFailed - DISK_LOW_BYTES - kept,
    );
  });

  /**
   * THE BAND WHERE THE FAILED POPULATION ALONE DECIDES THE SIGN, two fixtures
   * either side of it. A budget that dropped `totalCandidateBytes` from the sum
   * answers zero for both and passes every other case in this block.
   */
  it("answers zero just below the reserve and the remainder just above it", () => {
    expect(refusedHoldBudget(DISK_LOW_BYTES - 1, 0, 0)).toBe(0);
    expect(refusedHoldBudget(DISK_LOW_BYTES + 100, 0, 0)).toBe(100);
  });

  it("floors at zero rather than asking for a negative amount", () => {
    expect(refusedHoldBudget(0, 0, 4 * MB)).toBe(0);
  });

  /** The same asymmetry `retentionBudget` states: a null means we do not know. */
  it("falls back to the nominal hold when free space cannot be read", () => {
    expect(refusedHoldBudget(0, null, 6 * 1024 * MB)).toBe(
      REFUSED_WALKTHROUGH_HOLD_BYTES,
    );
  });
});

describe("selectHeldRefusedVideos", () => {
  const NOW = at("2026-09-05T12:00:00Z");

  it("holds a refusal from inside the window", () => {
    expect(
      selectHeldRefusedVideos(
        [candidate("/r", "2026-09-04T12:00:00Z", 10, true)],
        NOW,
        1000,
      ),
    ).toEqual(["/r"]);
  });

  it("drops one whose window has run out", () => {
    expect(
      selectHeldRefusedVideos(
        [candidate("/r", "2026-08-28T11:59:59Z", 10, true)],
        NOW,
        1000,
      ),
    ).toEqual([]);
  });

  /**
   * THE BOUNDARY, exactly at the window, and it purges. Derived from the
   * constant rather than written as a literal date, so the pair still means
   * "one tick inside" and "exactly at" if the window is ever changed.
   */
  it("purges at exactly the window and holds one tick inside it", () => {
    const edge = new Date(NOW.getTime() - REFUSED_WALKTHROUGH_HOLD_MS);
    const inside = new Date(edge.getTime() + 1);

    expect(
      selectHeldRefusedVideos(
        [
          {
            videoPath: "/edge",
            failedAt: edge,
            sizeBytes: 10,
            refused: true,
            dismissed: false,
          },
        ],
        NOW,
        1000,
      ),
    ).toEqual([]);
    expect(
      selectHeldRefusedVideos(
        [
          {
            videoPath: "/inside",
            failedAt: inside,
            sizeBytes: 10,
            refused: true,
            dismissed: false,
          },
        ],
        NOW,
        1000,
      ),
    ).toEqual(["/inside"]);
  });

  /**
   * THE NEGATIVE CONTROL. A retryable walkthrough is `selectRetainedVideos`'s
   * to judge, and holding one here would pay for it twice out of two budgets
   * and put free space below the reserve.
   */
  it("never holds a walkthrough that was not refused", () => {
    expect(
      selectHeldRefusedVideos(
        [candidate("/retryable", "2026-09-04T12:00:00Z", 10, false)],
        NOW,
        1000,
      ),
    ).toEqual([]);
  });

  /** The same accumulate rule as retention: a file that fits, fits. */
  it("skips one that does not fit and holds a smaller, older one that does", () => {
    expect(
      selectHeldRefusedVideos(
        [
          candidate("/big", "2026-09-04T12:00:00Z", 900, true),
          candidate("/small", "2026-09-03T12:00:00Z", 50, true),
        ],
        NOW,
        500,
      ),
    ).toEqual(["/small"]);
  });

  /**
   * NO FLOOR HERE, and that is the difference from `selectRetainedVideos`.
   * The retryable floor exists because a Retry control the PM can press is
   * worth a byte over the reserve; a refusal has no control beside it, so
   * holding one past the bound would be hoarding footage nobody can act on
   * while the disk fills.
   */
  it("holds nothing at all when the budget is zero", () => {
    expect(
      selectHeldRefusedVideos(
        [candidate("/r", "2026-09-04T12:00:00Z", 10, true)],
        NOW,
        0,
      ),
    ).toEqual([]);
  });

  it("breaks a tie on the path, so the answer does not depend on row order", () => {
    const rows = [
      candidate("/b", "2026-09-04T12:00:00Z", 10, true),
      candidate("/a", "2026-09-04T12:00:00Z", 10, true),
    ];
    expect(selectHeldRefusedVideos(rows, NOW, 10)).toEqual(["/a"]);
    expect(selectHeldRefusedVideos([...rows].reverse(), NOW, 10)).toEqual([
      "/a",
    ]);
  });

  it("holds the newer refusal first when the budget only fits one", () => {
    expect(
      selectHeldRefusedVideos(
        [
          candidate("/older", "2026-09-03T12:00:00Z", 10, true),
          candidate("/newer", "2026-09-04T12:00:00Z", 10, true),
        ],
        NOW,
        10,
      ),
    ).toEqual(["/newer"]);
  });
});

/**
 * THE INVARIANT THE TWO BUDGETS EXIST TO KEEP, composed the way the pass
 * composes them, over three disk states.
 *
 * Stated as an implication rather than flatly, because the retryable floor can
 * breach the reserve on its own by design: it keeps one walkthrough somebody
 * can still press Retry on. What this asserts is that the HOLD never makes that
 * worse.
 *
 * THE THIRD ROW IS THE ONE THAT BINDS, and it is worth naming because the
 * other two do not. A hold budget that forgot to credit `retryableKeptBytes`
 * double-spends the same free space, and on a disk under the reserve that is
 * 876MB of budget against the correct 376MB: it holds all 700MB of refusals
 * instead of 300MB and lands 324MB below the reserve. On the roomy disk and at
 * the reserve the refused population is smaller than either budget, so both
 * answer the same set and a reader trimming this to "the binding row" would
 * delete the only row that goes red.
 */
describe("the hold never takes free space below the reserve", () => {
  const population = [
    candidate("/refused-new", "2026-09-04T12:00:00Z", 400 * MB, true),
    candidate("/refused-old", "2026-09-02T12:00:00Z", 300 * MB, true),
    candidate("/retryable-new", "2026-09-04T11:00:00Z", 500 * MB),
    candidate("/retryable-old", "2026-09-01T11:00:00Z", 600 * MB),
  ];
  const total = population.reduce((sum, c) => sum + c.sizeBytes, 0);
  const NOW = at("2026-09-05T12:00:00Z");

  it.each([
    ["a roomy disk", 8 * 1024 * MB],
    ["a disk at the reserve", DISK_LOW_BYTES],
    ["a disk under the reserve", 100 * MB],
  ])("holds within the reserve on %s", (_label, free) => {
    const sizeOf = (paths: string[]) =>
      paths.reduce(
        (sum, p) => sum + population.find((c) => c.videoPath === p)!.sizeBytes,
        0,
      );

    const retained = selectRetainedVideos(
      population,
      retentionBudget(total, free),
    );
    const held = selectHeldRefusedVideos(
      population,
      NOW,
      refusedHoldBudget(total, free, sizeOf(retained)),
    );

    const freeAfterRetention = free + total - sizeOf(retained);
    const freeAfterHold = freeAfterRetention - sizeOf(held);

    if (freeAfterRetention >= DISK_LOW_BYTES) {
      expect(freeAfterHold).toBeGreaterThanOrEqual(DISK_LOW_BYTES);
    } else {
      // Already breached by the retryable floor, so the hold's only duty is to
      // add nothing to it.
      expect(freeAfterHold).toBe(freeAfterRetention);
    }
  });

  /**
   * THE ELSE BRANCH ABOVE, REACHED. None of the three disk states gets there:
   * they leave 8892MB, 1724MB and 1400MB free against a 1024MB reserve, so the
   * implication's second half had never once run and could have been written
   * wrong. It needs the retryable FLOOR to fire, which the three rows never
   * make it do, so it needs a population of its own.
   */
  it("adds nothing when the retryable floor has already breached the reserve", () => {
    const floored = [
      candidate("/refused", "2026-09-04T12:00:00Z", 100 * MB, true),
      candidate("/retryable", "2026-09-04T11:00:00Z", 900 * MB),
    ];
    const total = 1000 * MB;
    const free = 0;

    const retained = selectRetainedVideos(
      floored,
      retentionBudget(total, free),
    );
    // The budget clamps to zero and the floor keeps it regardless.
    expect(retentionBudget(total, free)).toBe(0);
    expect(retained).toEqual(["/retryable"]);

    const freeAfterRetention = free + total - 900 * MB;
    expect(freeAfterRetention).toBeLessThan(DISK_LOW_BYTES);

    const held = selectHeldRefusedVideos(
      floored,
      at("2026-09-05T12:00:00Z"),
      refusedHoldBudget(total, free, 900 * MB),
    );
    expect(refusedHoldBudget(total, free, 900 * MB)).toBe(0);
    expect(held).toEqual([]);
  });
});
