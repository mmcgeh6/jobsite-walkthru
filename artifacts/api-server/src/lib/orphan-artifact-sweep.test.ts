import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import {
  DISK_CRITICAL_BYTES,
  DISK_LOW_BYTES,
  ORPHAN_GRACE_MS,
  ORPHAN_SWEEP_INTERVAL_MS,
  screenshotDirForStoredPath,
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
    diskUsage: async () => ({ totalBytes: 10_000, freeBytes: 9_000 }),
    now: () => NOW,
    ...over,
  };
}

function roots() {
  return { screenshots, pdfs, staging };
}

describe("which directory a stored path belongs to", () => {
  it("maps a screenshot path to its report directory", () => {
    expect(
      screenshotDirForStoredPath("/a/shots", "/a/shots/report_x/frame_1.jpg"),
    ).toBe(path.resolve("/a/shots/report_x"));
  });

  it("maps an alternate frame one level deeper to the SAME directory", () => {
    // The reason this function walks instead of taking the dirname. A keep set
    // built with `dirname` protects screenshots and silently fails to protect
    // the strips of a report whose findings all have a null screenshot.
    expect(
      screenshotDirForStoredPath(
        "/a/shots",
        "/a/shots/report_x/strip_2/frame_3.jpg",
      ),
    ).toBe(path.resolve("/a/shots/report_x"));
  });

  it("refuses a file sitting directly in the root", () => {
    // It nominates no directory. Answering the root would put the whole tree
    // into the keep set, or into the removal set.
    expect(screenshotDirForStoredPath("/a/shots", "/a/shots/loose.jpg")).toBe(
      null,
    );
  });

  it("refuses the root itself", () => {
    expect(screenshotDirForStoredPath("/a/shots", "/a/shots")).toBe(null);
  });

  it("refuses a path outside the root", () => {
    expect(
      screenshotDirForStoredPath("/a/shots", "/a/other/report_x/f.jpg"),
    ).toBe(null);
  });

  it("refuses a sibling whose name merely starts with the root", () => {
    expect(
      screenshotDirForStoredPath("/a/shots", "/a/shots-archive/report_x/f.jpg"),
    ).toBe(null);
  });

  it("resolves a traversal before deciding, rather than after", () => {
    // Without `path.resolve` this reads as inside the root and the syscall
    // resolves the escape afterwards.
    expect(
      screenshotDirForStoredPath("/a/shots", "/a/shots/../evil/report_x/f.jpg"),
    ).toBe(null);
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
    // clean. This is the control for the refusal assertions above.
    const real = path.join(root, "real-shots");
    fs.mkdirSync(real, { recursive: true });
    const linkedRoot = path.join(root, "linked-shots");
    fs.symlinkSync(real, linkedRoot);
    const orphan = path.join(real, "report_dead");
    fs.mkdirSync(orphan);
    const t = new Date(NOW - STALE);
    fs.utimesSync(orphan, t, t);

    const result = await sweepOrphanArtifacts(
      { screenshots: linkedRoot, pdfs, staging },
      deps({
        listScreenshotEntries: () => listReal(linkedRoot),
      }),
    );
    // The entry is inside once both sides are realpathed, so this is the
    // control for the assertion above rather than a refusal: what must never
    // happen is a removal decided on the unresolved string.
    expect(result.refused.map((r) => r.reason)).not.toContain("outside");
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

  it("does not consult the database about staged files", async () => {
    // If it did, an empty keep set would look like the reason they were removed
    // and a populated one could protect a file nothing can reach.
    const staged = makeFile(staging, "ghi789");
    const keptPdfFiles = vi.fn(async () => new Set([staged]));
    const result = await sweepOrphanArtifacts(roots(), deps({ keptPdfFiles }));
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

describe("the constants", () => {
  it("gives an artifact an hour of grace, matching the video sweep", () => {
    expect(ORPHAN_GRACE_MS).toBe(60 * 60 * 1000);
  });

  it("runs every six hours", () => {
    expect(ORPHAN_SWEEP_INTERVAL_MS).toBe(6 * 60 * 60 * 1000);
  });

  it("puts the critical threshold at one walkthrough video", () => {
    // 500MB is the size the card behind this module is built on: below it the
    // next upload cannot land at all.
    expect(DISK_CRITICAL_BYTES).toBe(500 * 1024 * 1024);
    expect(DISK_LOW_BYTES).toBeGreaterThan(DISK_CRITICAL_BYTES);
  });
});
