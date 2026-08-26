import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { VIDEO_SWEEP_GRACE_MS } from "./job-runner";
import {
  DISK_CRITICAL_BYTES,
  DISK_LOW_BYTES,
  ORPHAN_GRACE_MS,
  ORPHAN_SWEEP_INTERVAL_MS,
  topLevelDirFor,
  sweepOrphanArtifacts,
  type OrphanSweepDeps,
  type OrphanSweepEntry,
} from "./orphan-artifact-sweep";

vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/**
 * A REAL directory tree, because containment is the point.
 *
 * A fake filesystem cannot hold a symlink, and a symlink escape is the defect
 * this repository has already shipped once in a sibling module, with a test
 * asserting the escape was correct. Everything else (the clock, the database,
 * the disk gauge) is injected so the test owns it.
 */
let root: string;
let screenshots: string;
let pdfs: string;
let staging: string;

const NOW = 1_800_000_000_000;
const STALE = ORPHAN_GRACE_MS + 60_000;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "orphan-sweep-"));
  screenshots = path.join(root, "screenshots");
  pdfs = path.join(root, "pdfs");
  staging = path.join(root, "photo-staging");
  for (const d of [screenshots, pdfs, staging]) {
    fs.mkdirSync(d, { recursive: true });
  }
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * `ageMs` defaults PAST the grace period, deliberately.
 *
 * The same trap `frame-strip-retention.test.ts` records: defaulting to "written
 * this instant" would make every removal fixture a fresh artifact, and the
 * suite would then codify the race the grace period exists to refuse. A fresh
 * unreferenced report directory is a report being generated right now.
 */
function makeDir(name: string, ageMs = STALE): string {
  const full = path.join(screenshots, name);
  fs.mkdirSync(full, { recursive: true });
  fs.writeFileSync(path.join(full, "frame_1.jpg"), "x");
  const t = new Date(NOW - ageMs);
  fs.utimesSync(full, t, t);
  return full;
}

function makeFile(dir: string, name: string, ageMs = STALE): string {
  const full = path.join(dir, name);
  fs.writeFileSync(full, "x");
  const t = new Date(NOW - ageMs);
  fs.utimesSync(full, t, t);
  return full;
}

/** Read a root the way the boot module does, so the fixtures decide nothing. */
async function listReal(dir: string): Promise<OrphanSweepEntry[]> {
  const names = await fsp.readdir(dir);
  const out: OrphanSweepEntry[] = [];
  for (const name of names) {
    const st = await fsp.lstat(path.join(dir, name));
    out.push({
      name,
      isDirectory: st.isDirectory(),
      isFile: st.isFile(),
      mtimeMs: st.mtimeMs,
    });
  }
  return out;
}

function deps(over: Partial<OrphanSweepDeps> = {}): OrphanSweepDeps {
  return {
    generationInProgress: async () => false,
    listScreenshotEntries: () => listReal(screenshots),
    listPdfEntries: () => listReal(pdfs),
    listStagedEntries: () => listReal(staging),
    keptScreenshotDirs: async () => new Set<string>(),
    keptPdfFiles: async () => new Set<string>(),
    removeDirectory: (dir) => fsp.rm(dir, { recursive: true, force: true }),
    removeFile: (file) => fsp.rm(file, { force: true }),
    freshMtimeMs: async (file) => {
      try {
        return (await fsp.lstat(file)).mtimeMs;
      } catch {
        return null;
      }
    },
    // ARMED by default in the fixtures, so every assertion above measures the
    // real removal. The rehearsal has its own describe block, which is the only
    // place that passes true.
    dryRun: false,
    diskUsage: async () => ({ totalBytes: 10_000, freeBytes: 9_000 }),
    now: () => NOW,
    ...over,
  };
}

function roots() {
  return { screenshots, pdfs, staging };
}

describe("which top-level directory a path belongs to", () => {
  // THE INPUT IS A DIRECTORY, never a file. Its caller collapses the filename
  // away in SQL first, so every fixture here is a directory. The earlier
  // version of this block passed full file paths, which is the input the
  // product never produces, and that is how a keep set that protected NOTHING
  // measured green across sixty-eight tests.
  const SHOTS = path.resolve("/a/shots");

  it("maps a report directory to itself", () => {
    // The shape `dirExpr` produces from a finding's screenshot path, and the
    // one the old contract answered null for.
    expect(topLevelDirFor("/a/shots", "/a/shots/report_x")).toBe(
      path.join(SHOTS, "report_x"),
    );
  });

  it("maps a strip directory up to its report directory", () => {
    // The shape `dirExpr` produces from an alternate frame, one level deeper.
    // Both depths must answer the same directory or the sweep protects one
    // population and deletes the other.
    expect(topLevelDirFor("/a/shots", "/a/shots/report_x/strip_2")).toBe(
      path.join(SHOTS, "report_x"),
    );
  });

  it("maps a thumbnail directory THREE levels down to the same report", () => {
    // The mirror image of the shipped defect. A contract that refused MORE than
    // two levels would pass every other assertion here and drop the directory
    // of any report whose thumbnails sit in their own subdirectory, which is
    // the shape the frame picker's fixture already produces.
    expect(topLevelDirFor("/a/shots", "/a/shots/report_x/strip_2/thumbs")).toBe(
      path.join(SHOTS, "report_x"),
    );
  });

  it("refuses the root itself", () => {
    // Nominating the root would put the whole tree into the keep set, or worse
    // into the removal set.
    expect(topLevelDirFor("/a/shots", "/a/shots")).toBe(null);
  });

  it("refuses a path outside the root", () => {
    expect(topLevelDirFor("/a/shots", "/a/other/report_x")).toBe(null);
  });

  it("refuses a sibling whose name merely starts with the root", () => {
    expect(topLevelDirFor("/a/shots", "/a/shots-archive/report_x")).toBe(null);
  });

  it("resolves a traversal before deciding, rather than after", () => {
    // Without `path.resolve` this reads as inside the root and the syscall
    // resolves the escape afterwards.
    expect(topLevelDirFor("/a/shots", "/a/shots/../evil/report_x")).toBe(null);
  });
});

describe("reclaiming screenshot directories", () => {
  it("removes a report directory no row points into", async () => {
    const orphan = makeDir("report_dead");
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedScreenshotDirs).toEqual([orphan]);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it("KEEPS a directory a surviving row still points into", async () => {
    // The card's acceptance criterion, with a live report's pictures put
    // directly in the sweep's path next to an orphan.
    const live = makeDir("report_live");
    const orphan = makeDir("report_dead");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ keptScreenshotDirs: async () => new Set([live]) }),
    );
    expect(result.removedScreenshotDirs).toEqual([orphan]);
    expect(fs.existsSync(path.join(live, "frame_1.jpg"))).toBe(true);
  });

  it("KEEPS an unreferenced directory younger than the grace period", async () => {
    // A report being generated right now: the pipeline writes frames before the
    // transaction that inserts the rows pointing at them.
    const fresh = makeDir("report_inflight", 5_000);
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedScreenshotDirs).toEqual([]);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("removes an entry sitting EXACTLY on the grace boundary", async () => {
    // The operator, not the constant. `>` and `>=` differ on precisely this one
    // millisecond and agree everywhere else, so without a fixture on the
    // boundary the comparison is untested and either spelling measures green.
    // An hour of untouched is an hour, so the boundary belongs to the sweep.
    const exact = makeDir("report_on_the_line", ORPHAN_GRACE_MS);
    expect(fs.statSync(exact).mtimeMs).toBe(NOW - ORPHAN_GRACE_MS);
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedScreenshotDirs).toEqual([exact]);
  });

  it("keeps an entry one millisecond inside the grace boundary", async () => {
    // The other side of the same line, so the pair pins the operator rather
    // than one arbitrary point on the correct side of it.
    const inside = makeDir("report_just_inside", ORPHAN_GRACE_MS - 1);
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedScreenshotDirs).toEqual([]);
    expect(fs.existsSync(inside)).toBe(true);
  });

  it("names a loose FILE in the screenshots root instead of removing it", async () => {
    const loose = makeFile(screenshots, "stray.jpg");
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.refused).toEqual([
      { path: loose, reason: "not-a-directory" },
    ]);
    expect(fs.existsSync(loose)).toBe(true);
  });

  it("refuses a SYMLINK standing where a report directory should be", async () => {
    // `lstat` is what makes this reachable: a symlink to a directory answers
    // true to `stat().isDirectory()`, and a recursive remove would then be
    // handed a path that resolves somewhere else entirely.
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    const link = path.join(screenshots, "report_link");
    fs.symlinkSync(outside, link);
    const t = new Date(NOW - STALE);
    fs.lutimesSync(link, t, t);

    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedScreenshotDirs).toEqual([]);
    expect(result.refused[0]?.reason).toBe("not-a-directory");
    expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
  });

  it("does not follow a symlink INSIDE a directory it removes", async () => {
    // The third of the three separate escapes. This one is a property of
    // `fs.rm`, not of any check here, so swapping the primitive for anything
    // that resolves before removing must go red.
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    const orphan = makeDir("report_dead");
    fs.symlinkSync(outside, path.join(orphan, "escape"));

    await sweepOrphanArtifacts(roots(), deps());
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
  });

  it("sweeps a root reached through a symlink, once BOTH sides are resolved", async () => {
    // On Render the data directory IS a mounted path, so resolving only the
    // candidate and not the root would put every real report directory outside
    // a root that had not been resolved. That failure is silent in the worst
    // way: it refuses everything and reclaims nothing while every counter reads
    // clean.
    //
    // SO THE ASSERTION IS THE REMOVAL, not the absence of a refusal. An earlier
    // version asserted only that no refusal said "outside", which review
    // measured as passing when the loop never called the remover at all, and
    // again when a relocated root was accepted rather than refused. An
    // assertion that cannot see the failure its own comment describes is worse
    // than no assertion.
    const real = path.join(root, "real-shots");
    fs.mkdirSync(real, { recursive: true });
    const linkedRoot = path.join(root, "linked-shots");
    fs.symlinkSync(real, linkedRoot);
    const orphan = path.join(real, "report_dead");
    fs.mkdirSync(orphan);
    fs.writeFileSync(path.join(orphan, "frame_1.jpg"), "x");
    const t = new Date(NOW - STALE);
    fs.utimesSync(orphan, t, t);

    const result = await sweepOrphanArtifacts(
      { screenshots: linkedRoot, pdfs, staging },
      deps({ listScreenshotEntries: () => listReal(linkedRoot) }),
    );

    expect(result.refused).toEqual([]);
    // The path REPORTED is the one the sweep was walking, not its realpath:
    // `containedIn` resolves both sides to compare them and then hands back the
    // resolved candidate rather than the real one. That is the right choice for
    // a log an operator reads against the paths their own configuration uses,
    // and it is asserted rather than assumed because the two are equal on every
    // machine where the data directory is not a mount.
    expect(result.removedScreenshotDirs).toEqual([
      path.join(linkedRoot, "report_dead"),
    ]);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it("records a removal that fails and carries on with the next entry", async () => {
    const first = makeDir("report_aaa");
    const second = makeDir("report_bbb");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({
        removeDirectory: async (dir) => {
          if (dir === first) throw new Error("EACCES");
          await fsp.rm(dir, { recursive: true, force: true });
        },
      }),
    );
    expect(result.refused).toEqual([
      { path: first, reason: "removal-failed", detail: "EACCES" },
    ]);
    expect(result.removedScreenshotDirs).toEqual([second]);
  });
});

describe("reclaiming stored PDFs", () => {
  it("removes a PDF no report names", async () => {
    const orphan = makeFile(pdfs, "report-9-dead-site-readiness.pdf");
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedPdfs).toEqual([orphan]);
  });

  it("KEEPS a PDF a surviving report names", async () => {
    const live = makeFile(pdfs, "report-1-live-site-readiness.pdf");
    const orphan = makeFile(pdfs, "report-9-dead-site-readiness.pdf");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ keptPdfFiles: async () => new Set([live]) }),
    );
    expect(result.removedPdfs).toEqual([orphan]);
    expect(fs.existsSync(live)).toBe(true);
  });

  it("KEEPS an unnamed PDF younger than the grace period", async () => {
    // The window inside `ensure-fresh-pdf.ts`: the temp file is renamed onto
    // the target and `pdf_path` is stamped in a separate statement afterwards.
    // Between the two the file exists and no row names it.
    const justRenamed = makeFile(pdfs, "report-3-site-readiness.pdf", 2_000);
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedPdfs).toEqual([]);
    expect(fs.existsSync(justRenamed)).toBe(true);
  });

  it("removes a stranded render temp file", async () => {
    // A killed render leaves this behind and no column ever names it.
    const temp = makeFile(pdfs, ".report-3-site-readiness.pdf.abc.tmp");
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedPdfs).toEqual([temp]);
  });

  it("KEEPS a temp file of a render in flight", async () => {
    const inflight = makeFile(pdfs, ".report-3.pdf.def.tmp", 1_000);
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedPdfs).toEqual([]);
    expect(fs.existsSync(inflight)).toBe(true);
  });

  it("names a DIRECTORY in the PDF root instead of recursing into it", async () => {
    const dir = path.join(pdfs, "unexpected");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "inner.pdf"), "x");
    const t = new Date(NOW - STALE);
    fs.utimesSync(dir, t, t);

    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.refused).toEqual([{ path: dir, reason: "not-a-file" }]);
    expect(fs.existsSync(path.join(dir, "inner.pdf"))).toBe(true);
  });
});

describe("a file rewritten between the listing and the removal", () => {
  it("is refused rather than deleted", async () => {
    // The PDF target path is DETERMINISTIC and reused: a stranded unnamed PDF
    // can age past the grace, and then a download renders a fresh one and
    // renames it onto that same path while the pass is still walking. The
    // listing that condemned it is by then several queries old. Removing it on
    // the old reading deletes a live document and leaves the row pointing at
    // nothing.
    const pdf = makeFile(pdfs, "report-3-site-readiness.pdf");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ freshMtimeMs: async () => NOW }),
    );
    expect(result.removedPdfs).toEqual([]);
    expect(result.refused).toEqual([
      { path: pdf, reason: "touched-since-listing" },
    ]);
    expect(fs.existsSync(pdf)).toBe(true);
  });

  it("is skipped silently when it has already gone", async () => {
    // Something else removed it, which is the outcome this pass wanted.
    makeFile(pdfs, "report-3-site-readiness.pdf");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ freshMtimeMs: async () => null }),
    );
    expect(result.removedPdfs).toEqual([]);
    expect(result.refused).toEqual([]);
  });

  it("is asked again for a STAGED file too", async () => {
    const staged = makeFile(staging, "abc");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ freshMtimeMs: async () => NOW }),
    );
    expect(result.removedStagedPhotos).toEqual([]);
    expect(result.refused).toEqual([
      { path: staged, reason: "touched-since-listing" },
    ]);
  });

  it("is NOT asked about a directory, which cannot come back to life", async () => {
    // The pipeline mints a fresh `report_<uuid>` for every run and never reuses
    // one, so an orphan directory stays an orphan. Asking would be a syscall
    // per entry for a case that cannot arise, and a fresh mtime on a directory
    // has an innocent cause the file case does not: the strip sweep removing an
    // expired `strip_N` from inside it.
    const orphan = makeDir("report_dead");
    const freshMtimeMs = vi.fn(async () => NOW);
    const result = await sweepOrphanArtifacts(roots(), deps({ freshMtimeMs }));
    expect(result.removedScreenshotDirs).toEqual([orphan]);
    expect(freshMtimeMs).not.toHaveBeenCalled();
  });

  it("never reaches the re-read when the LISTING already kept the entry", async () => {
    // The name used to promise a refusal on the re-read, which this body proves
    // does not happen: the entry is 5s old, the listing keeps it, and
    // `removeGuarded` is never called. Skipping early is what makes the recheck
    // cheap, and it is not a second chance to condemn. Renamed after review
    // pointed out that the title measured nothing about the re-read.
    const pdf = makeFile(pdfs, "report-4-site-readiness.pdf", 5_000);
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ freshMtimeMs: async () => NOW - STALE }),
    );
    // The LISTING kept it, so the recheck never ran. Skipping early is what
    // makes the recheck cheap; it is not a second chance to condemn.
    expect(result.removedPdfs).toEqual([]);
    expect(fs.existsSync(pdf)).toBe(true);
  });
});

describe("reclaiming staged photos", () => {
  it("removes a staged upload older than the grace period", async () => {
    // Nothing ever records one: multer writes it before the route runs and
    // every exit from that route unlinks it, so age is the only question there
    // is to ask.
    const staged = makeFile(staging, "abc123");
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedStagedPhotos).toEqual([staged]);
  });

  it("KEEPS a staged upload a request may still be holding", async () => {
    const fresh = makeFile(staging, "def456", 1_000);
    const result = await sweepOrphanArtifacts(roots(), deps());
    expect(result.removedStagedPhotos).toEqual([]);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("consults NEITHER keep set about a staged file", async () => {
    // Both, not one. An earlier version populated only the PDF set, so a
    // staging loop that consulted the SCREENSHOT set would have passed it: the
    // name claimed one property and the fixture measured another. Nothing ever
    // records a staged file, so a keep set that could name one would be a keep
    // set built from the wrong table.
    const staged = makeFile(staging, "ghi789");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({
        keptPdfFiles: async () => new Set([staged]),
        keptScreenshotDirs: async () => new Set([staged]),
      }),
    );
    expect(result.removedStagedPhotos).toEqual([staged]);
  });
});

describe("a pass that must not run", () => {
  it("removes NOTHING while a report is being generated", async () => {
    const orphanDir = makeDir("report_dead");
    const orphanPdf = makeFile(pdfs, "report-9-site-readiness.pdf");
    const staged = makeFile(staging, "abc");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ generationInProgress: async () => true }),
    );
    expect(result.skippedForGeneration).toBe(true);
    expect(result.removedScreenshotDirs).toEqual([]);
    expect(result.removedPdfs).toEqual([]);
    expect(result.removedStagedPhotos).toEqual([]);
    expect(fs.existsSync(orphanDir)).toBe(true);
    expect(fs.existsSync(orphanPdf)).toBe(true);
    expect(fs.existsSync(staged)).toBe(true);
  });

  it("skips the whole pass, not just the screenshot half", async () => {
    // Stated as its own assertion because "the PDF population is not written by
    // the pipeline" is a real argument for letting it proceed, and the choice
    // not to is deliberate.
    const listPdfEntries = vi.fn(async () => []);
    await sweepOrphanArtifacts(
      roots(),
      deps({ generationInProgress: async () => true, listPdfEntries }),
    );
    expect(listPdfEntries).not.toHaveBeenCalled();
  });

  it("still reports free space on a skipped pass", async () => {
    // A pass skipped for generation is when the disk is being written to
    // hardest, which makes it the reading an operator most wants.
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ generationInProgress: async () => true }),
    );
    expect(result.disk).toEqual({ totalBytes: 10_000, freeBytes: 9_000 });
  });

  it("reads the disk BEFORE removing anything", async () => {
    const order: string[] = [];
    makeDir("report_dead");
    await sweepOrphanArtifacts(
      roots(),
      deps({
        diskUsage: async () => {
          order.push("disk");
          return { totalBytes: 1, freeBytes: 1 };
        },
        removeDirectory: async () => {
          order.push("remove");
        },
      }),
    );
    expect(order).toEqual(["disk", "remove"]);
  });

  it("survives a platform that cannot answer the disk question", async () => {
    const orphan = makeDir("report_dead");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ diskUsage: async () => null }),
    );
    expect(result.disk).toBe(null);
    expect(result.removedScreenshotDirs).toEqual([orphan]);
  });
});

describe("the rehearsal, which is the production default", () => {
  it("decides everything and deletes nothing", async () => {
    const orphanDir = makeDir("report_dead");
    const orphanPdf = makeFile(pdfs, "report-9-site-readiness.pdf");
    const staged = makeFile(staging, "abc");

    const result = await sweepOrphanArtifacts(roots(), deps({ dryRun: true }));

    expect(result.wouldRemove.sort()).toEqual(
      [orphanDir, orphanPdf, staged].sort(),
    );
    expect(result.removedScreenshotDirs).toEqual([]);
    expect(result.removedPdfs).toEqual([]);
    expect(result.removedStagedPhotos).toEqual([]);
    expect(fs.existsSync(orphanDir)).toBe(true);
    expect(fs.existsSync(orphanPdf)).toBe(true);
    expect(fs.existsSync(staged)).toBe(true);
  });

  it("never calls a remover at all", async () => {
    // Stronger than checking the file is still there: a remover that was called
    // and happened to fail leaves the same filesystem behind and would report
    // `removal-failed`, so the two outcomes are distinguishable only here.
    makeDir("report_dead");
    const removeDirectory = vi.fn();
    const removeFile = vi.fn();
    await sweepOrphanArtifacts(
      roots(),
      deps({ dryRun: true, removeDirectory, removeFile }),
    );
    expect(removeDirectory).not.toHaveBeenCalled();
    expect(removeFile).not.toHaveBeenCalled();
  });

  it("applies the SAME keep set, so the list is the real decision", async () => {
    // The rehearsal exists to be read against the reports an operator knows
    // exist. A rehearsal that listed everything, or that skipped the predicate,
    // would be worse than nothing: it would either raise a false alarm or teach
    // someone to trust a list the armed pass does not produce.
    const live = makeDir("report_live");
    const orphan = makeDir("report_dead");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({ dryRun: true, keptScreenshotDirs: async () => new Set([live]) }),
    );
    expect(result.wouldRemove).toEqual([orphan]);
  });

  it("still records what it refused to touch", async () => {
    const loose = makeFile(screenshots, "stray.jpg");
    const result = await sweepOrphanArtifacts(roots(), deps({ dryRun: true }));
    expect(result.refused).toEqual([
      { path: loose, reason: "not-a-directory" },
    ]);
  });

  it("respects the grace period, so it cannot cry wolf about a live write", async () => {
    makeDir("report_inflight", 5_000);
    const result = await sweepOrphanArtifacts(roots(), deps({ dryRun: true }));
    expect(result.wouldRemove).toEqual([]);
  });
});

describe("a population that cannot be read", () => {
  it("SKIPS its own removals rather than running with an empty keep set", async () => {
    // The half that decides whether media survives. An empty keep set is not a
    // degraded answer, it is a licence to delete everything in that root, and
    // the shape that produces one is a transient database error.
    const orphan = makeDir("report_dead");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({
        keptScreenshotDirs: async () => {
          throw new Error("connection terminated");
        },
      }),
    );
    expect(result.removedScreenshotDirs).toEqual([]);
    expect(fs.existsSync(orphan)).toBe(true);
    expect(result.refused).toEqual([
      {
        path: path.resolve(screenshots),
        reason: "population-failed",
        detail: "connection terminated",
      },
    ]);
  });

  it("keeps going with the OTHER populations", async () => {
    const orphanPdf = makeFile(pdfs, "report-9-site-readiness.pdf");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({
        keptScreenshotDirs: async () => {
          throw new Error("boom");
        },
      }),
    );
    expect(result.removedPdfs).toEqual([orphanPdf]);
  });

  it("preserves what an EARLIER population already removed", async () => {
    // Without this the whole call rejects and the caller is handed nothing but
    // "could not reclaim", so the log and the disk disagree about what is on
    // the volume. Same defect as a silent failed removal, one level up.
    const orphanDir = makeDir("report_dead");
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({
        keptPdfFiles: async () => {
          throw new Error("gone");
        },
      }),
    );
    expect(result.removedScreenshotDirs).toEqual([orphanDir]);
    expect(result.refused).toEqual([
      {
        path: path.resolve(pdfs),
        reason: "population-failed",
        detail: "gone",
      },
    ]);
  });

  it("records a failed LISTING the same way", async () => {
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({
        listStagedEntries: async () => {
          throw new Error("EACCES");
        },
      }),
    );
    expect(result.refused).toEqual([
      {
        path: path.resolve(staging),
        reason: "population-failed",
        detail: "EACCES",
      },
    ]);
  });

  it("still reports the disk, because that is what the pass is for", async () => {
    const result = await sweepOrphanArtifacts(
      roots(),
      deps({
        keptScreenshotDirs: async () => {
          throw new Error("boom");
        },
      }),
    );
    expect(result.disk).toEqual({ totalBytes: 10_000, freeBytes: 9_000 });
  });
});

describe("the constants", () => {
  // A test that repeats an initialiser character for character detects an EDIT
  // and never a wrong value, which is restatement rather than testing. What is
  // left here is the two facts that have content: a relationship to a constant
  // declared somewhere else, and an ordering between two thresholds.
  it("gives an artifact the same grace the video sweep gives an upload", () => {
    // Stated in the docblock as "matching VIDEO_SWEEP_GRACE_MS", so it is
    // compared against that constant rather than against a copy of its value.
    // Either one moving alone is the thing worth catching.
    expect(ORPHAN_GRACE_MS).toBe(VIDEO_SWEEP_GRACE_MS);
  });

  it("sweeps less often than it grants grace", () => {
    // Not arithmetic for its own sake. An interval shorter than the grace means
    // a pass can only ever look at entries a previous pass already declined,
    // and one longer is what bounds how long an orphan sits.
    expect(ORPHAN_SWEEP_INTERVAL_MS).toBeGreaterThan(ORPHAN_GRACE_MS);
  });

  it("warns before it is too late to accept an upload", () => {
    // The whole point of two thresholds: the warning has to arrive while there
    // is still room for the next 500MB walkthrough.
    expect(DISK_LOW_BYTES).toBeGreaterThan(DISK_CRITICAL_BYTES);
  });
});
