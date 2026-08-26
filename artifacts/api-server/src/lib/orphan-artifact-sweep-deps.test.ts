import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";

/**
 * The layer between the database and the sweep, and the production filesystem
 * primitives. It had NO tests, and that is where the worst defect on this branch
 * lived: `dirExpr` collapses a filename away in SQL and `topLevelDirFor` was
 * written for a full file path, so `findings.screenshot_path` contributed
 * nothing to the keep set and every report directory without an alternate frame
 * was queued for deletion. Sixty-eight tests were green over it, because the
 * pure module was tested against one input shape and the SQL against another,
 * and nothing ran the composition.
 *
 * So this file tests the SEAM. The database is a stub because the statements
 * themselves are pinned elsewhere (`orphan-artifact-sweep-sql.test.ts` renders
 * them, gate section 14 executes them); what is under test here is the
 * JavaScript that turns rows into a set of directories.
 */

const rows: {
  findings: Array<{
    dir: string | null;
    originalDir: string | null;
    unrotatedDir: string | null;
  }>;
  candidates: Array<{ dir: string | null; thumbDir: string | null }>;
  reports: Array<{ id: number }>;
  pdfs: Array<{ pdfPath: string | null }>;
  jobCount: number;
} = {
  findings: [],
  candidates: [],
  reports: [],
  pdfs: [],
  jobCount: 0,
};

/**
 * A stub that answers by SHAPE, because that is all the caller distinguishes.
 *
 * Each builder is a thenable, the way a drizzle query is, so `await q()` in the
 * product works unchanged. `selectDistinct` versus `select` and the presence of
 * a `where` are what tell the four statements apart; keying on those rather than
 * on call order means reordering the calls in the product cannot silently
 * reassign a fixture to a different statement.
 */
vi.mock("@workspace/db", () => {
  const thenable = (data: unknown[]) => {
    const self: Record<string, unknown> = {
      from: () => self,
      where: () => self,
      then: (resolve: (v: unknown[]) => unknown) => resolve(data),
    };
    return self;
  };
  return {
    db: {
      selectDistinct: (fields: Record<string, unknown>) =>
        thenable(
          "thumbDir" in fields
            ? rows.candidates
            : "pdfPath" in fields
              ? rows.pdfs
              : rows.findings,
        ),
      select: (fields: Record<string, unknown>) =>
        thenable("n" in fields ? [{ n: rows.jobCount }] : rows.reports),
    },
    findingsTable: {
      screenshotPath: { name: "screenshot_path" },
      originalScreenshotPath: { name: "original_screenshot_path" },
      unrotatedScreenshotPath: { name: "unrotated_screenshot_path" },
    },
    findingFrameCandidatesTable: {
      path: { name: "path" },
      thumbPath: { name: "thumb_path" },
    },
    reportsTable: { id: { name: "id" }, pdfPath: { name: "pdf_path" } },
    reportJobsTable: { status: { name: "status" } },
  };
});

vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { keptScreenshotDirs, keptPdfFiles, listEntries, realDeps, diskUsage } =
  await import("./orphan-artifact-sweep-boot");
const { logger } = await import("./logger");
const { SCREENSHOTS_DIR } = await import("./storage-paths");

beforeEach(() => {
  vi.mocked(logger.error).mockClear();
  rows.findings = [];
  rows.candidates = [];
  rows.reports = [];
  rows.pdfs = [];
  rows.jobCount = 0;
});

const SHOTS = path.resolve(SCREENSHOTS_DIR);
const under = (...parts: string[]) => path.join(SHOTS, ...parts);

describe("the keep set, from rows to directories", () => {
  it("a finding's screenshot holds its report directory", async () => {
    // THE DEFECT THIS FILE EXISTS FOR. `dirExpr` has already stripped the
    // filename, so the row carries a directory; a contract written for a file
    // path answers null here and the keep set protects nothing at all.
    rows.findings = [
      { dir: under("report_alpha"), originalDir: null, unrotatedDir: null },
    ];
    expect(await keptScreenshotDirs()).toEqual(
      new Set([under("report_alpha")]),
    );
  });

  it("an alternate frame holds the report directory, not the strip", async () => {
    // One level deeper, and it must land on the same entry the sweep decides
    // about. A strip directory in the keep set protects nothing, because the
    // sweep only ever compares direct children of the root.
    rows.candidates = [
      {
        dir: under("report_alpha", "strip_1"),
        thumbDir: under("report_alpha", "strip_1", "thumbs"),
      },
    ];
    expect(await keptScreenshotDirs()).toEqual(
      new Set([under("report_alpha")]),
    );
  });

  it("reads the thumbnail column as well as the full frame", async () => {
    rows.candidates = [
      { dir: null, thumbDir: under("report_beta", "strip_2") },
    ];
    expect(await keptScreenshotDirs()).toEqual(new Set([under("report_beta")]));
  });

  it("holds the frame the picker can restore to", async () => {
    // `original_screenshot_path`. The delete route treats all three columns as
    // load-bearing together; a second remover over the same tree must not have
    // a narrower view than the one already shipped.
    rows.findings = [
      { dir: null, originalDir: under("report_gamma"), unrotatedDir: null },
    ];
    expect(await keptScreenshotDirs()).toEqual(
      new Set([under("report_gamma")]),
    );
  });

  it("holds the untouched copy a rotation can be undone to", async () => {
    rows.findings = [
      { dir: null, originalDir: null, unrotatedDir: under("report_delta") },
    ];
    expect(await keptScreenshotDirs()).toEqual(
      new Set([under("report_delta")]),
    );
  });

  it("every surviving report holds its own manual photo folder", async () => {
    // Derived, not observed: deleting one finding deliberately leaves its
    // picture on disk, so a live report can own a folder nothing points into.
    rows.reports = [{ id: 7 }, { id: 9 }];
    expect(await keptScreenshotDirs()).toEqual(
      new Set([under("report_manual_7"), under("report_manual_9")]),
    );
  });

  it("skips a null without putting anything in the set", async () => {
    // `regexp_replace` of NULL is NULL, and all three finding columns are
    // nullable. A null that resolved to the root would hold the entire tree.
    rows.findings = [{ dir: null, originalDir: null, unrotatedDir: null }];
    rows.candidates = [{ dir: null, thumbDir: null }];
    expect(await keptScreenshotDirs()).toEqual(new Set());
  });

  it("SAYS SO LOUDLY when a stored path is not under the swept root", async () => {
    // A short keep set on this code path is unrecoverable data loss, so it must
    // not be silent. The realistic cause is DATA_DIR respelled to a mount alias
    // of the same volume: the stored rows keep the old prefix and never enter
    // the keep set, while enumeration through the new alias finds the same live
    // files and every counter reads clean.
    rows.findings = [
      {
        dir: "/somewhere/else/report_x",
        originalDir: null,
        unrotatedDir: null,
      },
    ];
    expect(await keptScreenshotDirs()).toEqual(new Set());
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        examples: ["/somewhere/else/report_x"],
        total: 1,
      }),
      expect.stringContaining("outside the directory this process sweeps"),
    );
  });

  it("does not cry foreign about a null or about the root itself", async () => {
    // A null is an absent screenshot, which is routine. The root itself is
    // refused by the contract for a different reason, and reporting either as a
    // misconfiguration would make the loud message worthless by crying wolf on
    // every deployment.
    rows.findings = [{ dir: null, originalDir: null, unrotatedDir: null }];
    rows.candidates = [{ dir: SHOTS, thumbDir: null }];
    await keptScreenshotDirs();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("collapses the many rows of one report into one entry", async () => {
    rows.findings = [
      { dir: under("report_alpha"), originalDir: null, unrotatedDir: null },
    ];
    rows.candidates = [
      { dir: under("report_alpha", "strip_1"), thumbDir: null },
      { dir: under("report_alpha", "strip_2"), thumbDir: null },
    ];
    expect(await keptScreenshotDirs()).toEqual(
      new Set([under("report_alpha")]),
    );
  });
});

describe("the PDF keep set", () => {
  it("resolves what it stores, so a comparison cannot miss on spelling", async () => {
    rows.pdfs = [{ pdfPath: "/data/uploads/pdfs/../pdfs/report-1.pdf" }];
    expect(await keptPdfFiles()).toEqual(
      new Set([path.resolve("/data/uploads/pdfs/report-1.pdf")]),
    );
  });

  it("drops a null rather than adding one", async () => {
    rows.pdfs = [{ pdfPath: null }];
    expect(await keptPdfFiles()).toEqual(new Set());
  });
});

describe("reading a root the way production reads it", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "orphan-deps-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports a real directory as a directory", async () => {
    fs.mkdirSync(path.join(root, "report_x"));
    const [entry] = await listEntries(root);
    expect(entry).toMatchObject({
      name: "report_x",
      isDirectory: true,
      isFile: false,
    });
  });

  it("reports a SYMLINK to a directory as NEITHER", async () => {
    // The `lstat` versus `stat` guard, on the production reader. With `stat`
    // this entry answers `isDirectory: true` and the sweep hands a recursive
    // remove a path that resolves somewhere else entirely. Swapping the call
    // used to leave the whole suite green, because the test named for this
    // guarantee got its entries from the fixture's own reimplementation.
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, "report_link"));
    const entry = (await listEntries(root)).find(
      (e) => e.name === "report_link",
    );
    expect(entry).toMatchObject({ isDirectory: false, isFile: false });
  });

  it("reports a SYMLINK to a file as NEITHER", async () => {
    const target = path.join(root, "target.pdf");
    fs.writeFileSync(target, "x");
    fs.symlinkSync(target, path.join(root, "link.pdf"));
    const entry = (await listEntries(root)).find((e) => e.name === "link.pdf");
    expect(entry).toMatchObject({ isDirectory: false, isFile: false });
  });

  it("carries the mtime the grace period reads", async () => {
    const dir = path.join(root, "report_y");
    fs.mkdirSync(dir);
    const when = new Date(1_700_000_000_000);
    fs.utimesSync(dir, when, when);
    const [entry] = await listEntries(root);
    expect(entry?.mtimeMs).toBe(1_700_000_000_000);
  });

  it("skips an entry that disappears between the readdir and the stat", async () => {
    // Something else removed it, which is the outcome this pass wanted anyway.
    fs.mkdirSync(path.join(root, "report_z"));
    const spy = vi
      .spyOn(fsp, "lstat")
      .mockRejectedValueOnce(
        Object.assign(new Error("gone"), { code: "ENOENT" }),
      );
    await expect(listEntries(root)).resolves.toEqual([]);
    spy.mockRestore();
  });
});

describe("the production removal primitives", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "orphan-rm-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("removes a directory WITHOUT following a symlink inside it", async () => {
    // The third of the three guards, and a property of `fs.rm` rather than of
    // any check in this repository. Asserted against the REAL primitive:
    // swapping it for `fs.rmdir` used to leave the whole suite green because
    // the assertion ran against the fixture's copy.
    const keep = path.join(root, "keep");
    fs.mkdirSync(keep);
    fs.writeFileSync(path.join(keep, "precious.jpg"), "x");
    const doomed = path.join(root, "report_dead");
    fs.mkdirSync(doomed);
    fs.writeFileSync(path.join(doomed, "frame_1.jpg"), "x");
    fs.symlinkSync(keep, path.join(doomed, "escape"));

    await realDeps({}).removeDirectory(doomed);

    expect(fs.existsSync(doomed)).toBe(false);
    expect(fs.existsSync(path.join(keep, "precious.jpg"))).toBe(true);
  });

  it("removes a file, and does not throw over one already gone", async () => {
    const file = path.join(root, "one.pdf");
    fs.writeFileSync(file, "x");
    await realDeps({}).removeFile(file);
    expect(fs.existsSync(file)).toBe(false);
    await expect(realDeps({}).removeFile(file)).resolves.toBeUndefined();
  });

  it("reads the LINK's own mtime on the recheck, not its target's", async () => {
    // Unreachable through the sweep today, because an entry only reaches the
    // recheck after `lstat` reported it a regular file, so a symlink was
    // already refused. Pinned anyway, and this is the reason: the mutation
    // survived the whole suite, which means the intent lived only in a comment.
    // A guard whose correctness rests on a caller two functions away is one
    // refactor from being wrong, and this one decides whether a live document
    // is deleted.
    const target = path.join(root, "target.pdf");
    fs.writeFileSync(target, "x");
    const old = new Date(1_600_000_000_000);
    fs.utimesSync(target, old, old);
    const link = path.join(root, "link.pdf");
    fs.symlinkSync(target, link);
    const linkTime = new Date(1_700_000_000_000);
    fs.lutimesSync(link, linkTime, linkTime);

    await expect(realDeps({}).freshMtimeMs(link)).resolves.toBe(
      1_700_000_000_000,
    );
  });

  it("answers null for a file that is not there", async () => {
    await expect(
      realDeps({}).freshMtimeMs(path.join(root, "absent.pdf")),
    ).resolves.toBe(null);
  });

  it("removes the LINK rather than its target", async () => {
    const target = path.join(root, "target.pdf");
    fs.writeFileSync(target, "x");
    const link = path.join(root, "link.pdf");
    fs.symlinkSync(target, link);
    await realDeps({}).removeFile(link);
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
  });
});

describe("the disk gauge", () => {
  it("reports the space available to THIS process, not the reserved total", async () => {
    // `bavail` and `bfree` differ by the blocks only root may use, and this
    // process is not root on the host. Reporting `bfree` would say there is
    // room in exactly the window where an upload starts failing. Compared
    // against a statfs taken here, so the assertion pins the FIELD rather than
    // restating the arithmetic.
    const st = await fsp.statfs(SCREENSHOTS_DIR);
    const usage = await diskUsage();
    expect(usage).toEqual({
      totalBytes: Number(st.blocks) * Number(st.bsize),
      freeBytes: Number(st.bavail) * Number(st.bsize),
    });
    expect(Number(st.bavail)).not.toBe(Number(st.blocks));
  });

  it("answers null rather than throwing when the platform cannot say", async () => {
    const spy = vi
      .spyOn(fsp, "statfs")
      .mockRejectedValueOnce(new Error("ENOTSUP"));
    await expect(diskUsage()).resolves.toBe(null);
    spy.mockRestore();
  });
});
