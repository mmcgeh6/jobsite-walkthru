import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  STRIP_TTL_MS,
  EXTRACTION_BUDGET_MS,
  STRIP_SWEEP_INTERVAL_MS,
  WORKDIR_GRACE_MS,
  WORKDIR_NAME,
  sweepStripDirectories,
  type StripSweepDeps,
} from "./frame-strip-retention";

vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/**
 * A real directory tree, because containment is the point.
 *
 * A fake filesystem cannot have a symlink, and the escape this sweep refuses is
 * the one this repository already shipped once. Everything else is injected so
 * the clock and the database are under the test's control.
 */
let root: string;
let reportDir: string;

const NOW = 1_800_000_000_000;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "strip-sweep-"));
  reportDir = path.join(root, "report_abc");
  fs.mkdirSync(reportDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * `ageMs` defaults PAST the grace period, deliberately.
 *
 * An earlier version defaulted to 0, so every removal fixture was a directory
 * written this instant, and the suite asserted such a directory is removed. That
 * codified the race the sweep now refuses: a strip directory is unreferenced for
 * the whole extraction phase, so a fresh unreferenced one is a report being
 * generated right now, not a dead one.
 */
function makeDir(name: string, ageMs = WORKDIR_GRACE_MS + 60_000): string {
  const full = path.join(reportDir, name);
  fs.mkdirSync(full, { recursive: true });
  fs.writeFileSync(path.join(full, "strip_001.jpg"), "x");
  const t = new Date(NOW - ageMs);
  fs.utimesSync(full, t, t);
  return full;
}

function deps(over: Partial<StripSweepDeps> = {}): StripSweepDeps {
  const removed: string[] = [];
  return {
    listReportDirs: async () => [reportDir],
    listEntries: async (dir) =>
      fs.readdirSync(dir, { withFileTypes: true }).map((d) => ({
        name: d.name,
        isDirectory: d.isDirectory(),
        mtimeMs: fs.lstatSync(path.join(dir, d.name)).mtimeMs,
      })),
    remove: async (p) => {
      removed.push(p);
      fs.rmSync(p, { recursive: true, force: true });
    },
    liveStripDirs: async () => new Set<string>(),
    generationInProgress: async () => false,
    now: () => NOW,
    ...over,
  };
}

describe("the retention constants", () => {
  // A boot hook would make retention mean "the TTL, or until the next deploy,
  // whichever is longer". The interval is what correlates the trigger with the
  // deadline, and it has to be well inside the horizon it enforces.
  it("sweeps far more often than the horizon it enforces", () => {
    expect(STRIP_SWEEP_INTERVAL_MS).toBeLessThan(STRIP_TTL_MS / 24);
  });

  // The budget bounds the OPTIONAL half of extraction. Set at or above the
  // existing worst case it bounds nothing, which is how a limit ends up being
  // documentation instead of a limit.
  it("bounds extraction well inside the existing worst case", () => {
    const existingWorstCase = 30 * 30_000;
    expect(EXTRACTION_BUDGET_MS).toBeLessThan(existingWorstCase / 2);
    expect(EXTRACTION_BUDGET_MS).toBeGreaterThan(60_000);
  });

  it("gives a working directory long enough that nothing live is swept", () => {
    expect(WORKDIR_GRACE_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);
  });

  it("matches the transient working directories and nothing else", () => {
    expect(WORKDIR_NAME.test(".cand-Ab3xY9")).toBe(true);
    expect(WORKDIR_NAME.test("strip_1")).toBe(false);
    expect(WORKDIR_NAME.test("cand_1.jpg")).toBe(false);
  });
});

describe("sweeping strip directories", () => {
  it("removes a strip the database no longer holds", async () => {
    const dead = makeDir("strip_1");
    const out = await sweepStripDirectories(root, deps());
    expect(out.removedStrips).toEqual([dead]);
    expect(fs.existsSync(dead)).toBe(false);
  });

  // THE DATABASE DECIDES, not the mtime. Strip files are written once and never
  // touched, so a live strip's directory is always old. A sweep that read the
  // mtime would delete the frames of every report more than a week old while
  // their rows still said they were available.
  it("keeps a strip the database still holds, however old the files are", async () => {
    const live = makeDir("strip_1", STRIP_TTL_MS * 10);
    const out = await sweepStripDirectories(
      root,
      deps({ liveStripDirs: async () => new Set([live]) }),
    );
    expect(out.removedStrips).toEqual([]);
    expect(fs.existsSync(live)).toBe(true);
  });

  // BOTH COUNTS IN ONE TEST. Asserting only that the live one survived passes
  // with the entire sweep deleted, which is the shape this repo has recorded as
  // half hollow.
  it("removes exactly the dead one and keeps exactly the live one", async () => {
    const live = makeDir("strip_1");
    const dead = makeDir("strip_2");
    const out = await sweepStripDirectories(
      root,
      deps({ liveStripDirs: async () => new Set([live]) }),
    );
    expect(out.removedStrips).toEqual([dead]);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(dead)).toBe(false);
  });

  // THE RACE THE GRACE PERIOD EXISTS FOR, and it is the defect three reviewers
  // found. `extractStrip` creates `strip_<n>` in the extraction loop; the rows
  // that make it live are inserted at the END of generation, minutes later on a
  // thirty-finding report. For that whole window the directory is on disk with
  // no row. Without the grace, an hourly tick landing inside it deletes strips
  // already extracted, and the transaction then commits rows naming files that
  // are gone: the surface reports frames available and every one of them 404s,
  // for the whole retention window, with no path to "expired".
  it("keeps a FRESH unreferenced strip, because a report may be generating it", async () => {
    const midGeneration = makeDir("strip_1", 60_000);
    const out = await sweepStripDirectories(root, deps());
    expect(out.removedStrips).toEqual([]);
    expect(fs.existsSync(midGeneration)).toBe(true);
  });

  it("is exclusive at the strip grace boundary too", async () => {
    makeDir("strip_1", WORKDIR_GRACE_MS);
    expect((await sweepStripDirectories(root, deps())).removedStrips).toEqual(
      [],
    );
    fs.rmSync(path.join(reportDir, "strip_1"), {
      recursive: true,
      force: true,
    });
    const past = makeDir("strip_2", WORKDIR_GRACE_MS + 1);
    expect((await sweepStripDirectories(root, deps())).removedStrips).toEqual([
      past,
    ]);
  });

  // A live subject in the same fixture, so the two empty arrays cannot be
  // satisfied by a sweep that listed nothing at all.
  it("ignores anything that is not one of its two shapes", async () => {
    makeDir("cand_1");
    fs.writeFileSync(path.join(reportDir, "frame_1.jpg"), "x");
    const real = makeDir("strip_7");
    const out = await sweepStripDirectories(root, deps());
    expect(out.removedStrips).toEqual([real]);
    expect(out.removedWorkdirs).toEqual([]);
    expect(fs.existsSync(path.join(reportDir, "cand_1"))).toBe(true);
    expect(fs.existsSync(path.join(reportDir, "frame_1.jpg"))).toBe(true);
  });
});

describe("sweeping abandoned working directories", () => {
  it("removes one past the grace period", async () => {
    const old = makeDir(".cand-Ab3xY9", WORKDIR_GRACE_MS + 1000);
    const out = await sweepStripDirectories(root, deps());
    expect(out.removedWorkdirs).toEqual([old]);
  });

  // The job runner is kicked before this ever runs, so a requeued job can be
  // mid-extraction while the sweep walks. Removing its working directory would
  // take the frames out from under a live extraction.
  it("keeps one still inside the grace period", async () => {
    const fresh = makeDir(".cand-Ab3xY9", 1000);
    const out = await sweepStripDirectories(root, deps());
    expect(out.removedWorkdirs).toEqual([]);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  // The boundary itself, seeded relative to the injected clock rather than to
  // wall time. Seeded off wall time the fixture drifts past the boundary while
  // the test runs and the comparison passes on elapsed time instead of on the
  // operator.
  it("is exclusive at the boundary", async () => {
    makeDir(".cand-exactly", WORKDIR_GRACE_MS);
    const atBoundary = await sweepStripDirectories(root, deps());
    expect(atBoundary.removedWorkdirs).toEqual([]);

    fs.rmSync(path.join(reportDir, ".cand-exactly"), {
      recursive: true,
      force: true,
    });
    const past = makeDir(".cand-past", WORKDIR_GRACE_MS + 1);
    const afterBoundary = await sweepStripDirectories(root, deps());
    expect(afterBoundary.removedWorkdirs).toEqual([past]);
  });

  // A working directory is decided by mtime, so unlike a strip it is NOT
  // protected by the database. Stated as a test because the two populations
  // read alike and are governed differently.
  it("does not consult the database for a working directory", async () => {
    const old = path.join(reportDir, ".cand-Ab3xY9");
    makeDir(".cand-Ab3xY9", WORKDIR_GRACE_MS + 1000);
    const out = await sweepStripDirectories(
      root,
      deps({ liveStripDirs: async () => new Set([old]) }),
    );
    expect(out.removedWorkdirs).toEqual([old]);
  });
});

describe("what it refuses", () => {
  // The escape this repository already shipped once, with a test asserting it
  // was correct. A link inside the tree stays lexically contained, so nothing
  // but the realpath comparison catches it.
  it("refuses a strip name that is a symlink to another report's directory", async () => {
    const victim = path.join(root, "report_victim");
    fs.mkdirSync(victim, { recursive: true });
    fs.writeFileSync(path.join(victim, "frame_1.jpg"), "someone's screenshot");
    fs.symlinkSync(victim, path.join(reportDir, "strip_9"), "dir");

    const out = await sweepStripDirectories(root, deps());
    expect(out.removedStrips).toEqual([]);
    // The REASON, not just the count. An operator seeing `relocated` knows a
    // symlink is sitting inside a report directory; `outside` would send them
    // somewhere else entirely. Reported as not-a-directory because lstat sees
    // the link before containment is ever consulted, which is the first of the
    // three guards the module docblock names.
    expect(out.refused).toEqual([
      { path: path.join(reportDir, "strip_9"), reason: "not-a-directory" },
    ]);
    expect(fs.existsSync(path.join(victim, "frame_1.jpg"))).toBe(true);
  });

  it("refuses a strip name that is a plain file", async () => {
    fs.writeFileSync(path.join(reportDir, "strip_4"), "not a directory");
    const out = await sweepStripDirectories(root, deps());
    expect(out.removedStrips).toEqual([]);
    expect(out.refused).toEqual([
      { path: path.join(reportDir, "strip_4"), reason: "not-a-directory" },
    ]);
  });

  // The positive control for the two refusals above. Without it they would both
  // pass against a sweep that refused everything.
  it("removes an ordinary strip directory in the same tree", async () => {
    fs.writeFileSync(path.join(reportDir, "strip_4"), "not a directory");
    const ordinary = makeDir("strip_5");
    const out = await sweepStripDirectories(root, deps());
    expect(out.removedStrips).toEqual([ordinary]);
  });
});

describe("a report being generated", () => {
  // THE GRACE PERIOD ALONE CANNOT CLOSE THIS. The primary extraction has no
  // report-level deadline, so a report with enough findings spends
  // FFMPEG_TIMEOUT_MS on each of them and outruns any fixed grace: 120 wedged
  // findings is sixty minutes on its own, which is the grace exactly. Asking is
  // what makes the answer independent of how long a report takes.
  it("removes nothing at all while a report is mid-generation", async () => {
    const fresh = makeDir("strip_1", 60_000);
    const old = makeDir("strip_2", STRIP_TTL_MS * 2);
    const workdir = makeDir(".cand-Ab3xY9", WORKDIR_GRACE_MS + 1000);
    const out = await sweepStripDirectories(
      root,
      deps({ generationInProgress: async () => true }),
    );
    expect(out.removedStrips).toEqual([]);
    expect(out.removedWorkdirs).toEqual([]);
    expect(out.skippedForGeneration).toBe(true);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(workdir)).toBe(true);
  });

  // The control. Without it the case above passes against a sweep that skipped
  // unconditionally, which would reclaim nothing for ever.
  it("removes the same directory once no report is generating", async () => {
    const old = makeDir("strip_2", STRIP_TTL_MS * 2);
    const out = await sweepStripDirectories(root, deps());
    expect(out.removedStrips).toEqual([old]);
    expect(out.skippedForGeneration).toBeUndefined();
  });

  // Asked BEFORE the walk, so a pass during generation costs one query rather
  // than a full traversal of every report directory.
  it("does not even list the tree while a report is generating", async () => {
    const listed = vi.fn(async () => [reportDir]);
    await sweepStripDirectories(
      root,
      deps({
        generationInProgress: async () => true,
        listReportDirs: listed,
      }),
    );
    expect(listed).not.toHaveBeenCalled();
  });
});

describe("resilience", () => {
  // THE RACE THE `absent` BRANCH ACTUALLY COVERS, which is not the one it looks
  // like. `containedIn` realpaths the PARENT of the candidate, so for this
  // caller it can only report `absent` when the REPORT DIRECTORY has gone: a
  // report deleted while the pass was walking, which `sweepReportArtifacts`
  // does. An entry that vanishes under a parent that still exists resolves as
  // `inside` and is removed with `force`, which succeeds silently; that is a
  // count being one high, not a wrong action, and it is not worth machinery.
  //
  // Written after a first version of this test aimed at the entry instead and
  // failed, which is how the distinction got established rather than assumed.
  it("skips a directory whose report was deleted mid-pass", async () => {
    makeDir("strip_1");
    const out = await sweepStripDirectories(
      root,
      deps({
        listEntries: async (dir) => {
          const entries = fs
            .readdirSync(dir, { withFileTypes: true })
            .map((d) => ({
              name: d.name,
              isDirectory: d.isDirectory(),
              mtimeMs: fs.lstatSync(path.join(dir, d.name)).mtimeMs,
            }));
          // The whole report goes, after the listing.
          fs.rmSync(dir, { recursive: true, force: true });
          return entries;
        },
      }),
    );
    expect(out.removedStrips).toEqual([]);
    expect(out.refused).toEqual([]);
  });

  // One unremovable directory must not abandon the rest. Otherwise a single
  // EACCES stops the disk being reclaimed at all, which is the failure the
  // sweep exists to prevent.
  it("carries on after a removal fails", async () => {
    makeDir("strip_1");
    const second = makeDir("strip_2");
    let first = true;
    const out = await sweepStripDirectories(
      root,
      deps({
        remove: async (p) => {
          if (first) {
            first = false;
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          }
          fs.rmSync(p, { recursive: true, force: true });
        },
      }),
    );
    expect(out.removedStrips).toEqual([second]);
  });

  it("carries on after a report directory cannot be listed", async () => {
    const dead = makeDir("strip_1");
    const out = await sweepStripDirectories(
      root,
      deps({
        listReportDirs: async () => [path.join(root, "gone"), reportDir],
        listEntries: async (dir) => {
          if (dir.endsWith("gone")) throw new Error("ENOENT");
          return fs.readdirSync(dir, { withFileTypes: true }).map((d) => ({
            name: d.name,
            isDirectory: d.isDirectory(),
            mtimeMs: fs.lstatSync(path.join(dir, d.name)).mtimeMs,
          }));
        },
      }),
    );
    expect(out.removedStrips).toEqual([dead]);
  });

  it("reports nothing removed on an empty tree rather than throwing", async () => {
    const out = await sweepStripDirectories(
      root,
      deps({ listReportDirs: async () => [] }),
    );
    expect(out).toEqual({
      removedStrips: [],
      removedWorkdirs: [],
      refused: [],
    });
  });
});
