import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// Set BEFORE the dynamic import below: storage-paths.ts reads DATA_DIR at
// module scope and mkdirs from it, so a static import would bind the real
// working directory and this suite would remove files from a developer's
// checkout. The pattern is copied from ensure-fresh-pdf.test.ts.
const realTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "report-artifacts-"));

// DATA_DIR is a SYMLINK to the real directory, for the whole file.
//
// Not decoration. On Render DATA_DIR is a mounted disk, and every assertion
// here would otherwise run against a path with no symlink in it, which is the
// one shape the containment guard handles without thinking about it. Pointing
// the root through a link means all sixteen tests below exercise the case: if
// the guard ever returns a realpathed path to its callers, or compares a
// realpathed candidate against an unresolved root, this file goes red as a
// whole rather than in one test somebody could delete.
//
// It also stands in for macOS, where os.tmpdir() already resolves through
// /var -> /private/var and Linux does not, so a defect of exactly this kind is
// invisible on the machine most of this was written on.
const tempDir = path.join(
  path.dirname(realTempDir),
  `${path.basename(realTempDir)}-link`,
);
fs.symlinkSync(realTempDir, tempDir, "dir");
process.env.DATA_DIR = tempDir;

const { sweepReportArtifacts } = await import("./report-artifacts");
const { PDFS_DIR, SCREENSHOTS_DIR, UPLOADS_DIR } =
  await import("./storage-paths");

afterAll(() => {
  fs.rmSync(realTempDir, { recursive: true, force: true });
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Nothing survives unless a test says so. */
const referencesNothing = {
  isDirectoryStillReferenced: async () => false,
  isFileStillReferenced: async () => false,
};

function writeFile(target: string, contents = "x"): string {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  return target;
}

beforeEach(() => {
  // The whole uploads tree, not just the two roots: several tests deliberately
  // write just OUTSIDE them, and a leftover there would make the next test's
  // "this survived" assertion true for the wrong reason.
  fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
  for (const dir of [PDFS_DIR, SCREENSHOTS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

describe("sweeping a deleted report's artifacts", () => {
  it("removes the PDF and the whole screenshot directory", async () => {
    const pdf = writeFile(path.join(PDFS_DIR, "report_7.pdf"));
    const dir = path.join(SCREENSHOTS_DIR, "report_abc-123");
    const shot = writeFile(path.join(dir, "finding_1.jpg"));
    // A frame the pipeline extracted but no finding kept. Removing the
    // directory rather than only the listed files is what collects these.
    const stray = writeFile(path.join(dir, "candidate_4.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: pdf, screenshotPaths: [shot] },
      referencesNothing,
    );

    expect(result.refused).toEqual([]);
    expect(result.removedFiles).toContain(pdf);
    expect(result.removedDirectories).toEqual([dir]);
    expect(fs.existsSync(pdf)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(stray)).toBe(false);
  });

  it("removes a pipeline directory and a manual-photo directory together", async () => {
    // Both shapes exist on a real report: frames extracted from the video land
    // in report_<uuid>, and photos a PM took land in report_manual_<id>.
    const pipelineDir = path.join(SCREENSHOTS_DIR, "report_9f2c-uuid");
    const manualDir = path.join(SCREENSHOTS_DIR, "report_manual_12");
    const fromVideo = writeFile(path.join(pipelineDir, "f1.jpg"));
    const fromPhone = writeFile(path.join(manualDir, "p1.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [fromVideo, fromPhone] },
      referencesNothing,
    );

    expect(result.refused).toEqual([]);
    expect(result.removedDirectories.sort()).toEqual(
      [manualDir, pipelineDir].sort(),
    );
    expect(fs.existsSync(pipelineDir)).toBe(false);
    expect(fs.existsSync(manualDir)).toBe(false);
  });

  it("tolerates a report that never had a PDF or any screenshots", async () => {
    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [null, null] },
      referencesNothing,
    );

    expect(result.removedFiles).toEqual([]);
    expect(result.removedDirectories).toEqual([]);
    expect(result.refused).toEqual([]);
    // And it SAYS the pipeline directory is unreachable rather than reporting a
    // clean sweep. The first version of this test asserted the whole result
    // object equalled three empty arrays, which codified the gap as correct:
    // report-pipeline creates report_<uuid> before it knows whether a frame
    // will come out, so a report generated without ffmpeg has null paths
    // everywhere and its directory outlives it with nothing able to name it.
    // Raised by the red team.
    expect(result.pipelineDirectoryUnreachable).toBe(true);
  });

  it("removes the manual photo directory even when nothing points at it", async () => {
    // The half of that gap which IS closable: report_manual_<id> follows from
    // the report id, so it never needed a surviving path to be found. A PM who
    // added photos and then deleted those findings one by one used to leave the
    // whole folder behind.
    const manualDir = path.join(SCREENSHOTS_DIR, "report_manual_5");
    const stranded = writeFile(path.join(manualDir, "photo.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [] },
      referencesNothing,
    );

    expect(result.removedDirectories).toEqual([path.resolve(manualDir)]);
    expect(fs.existsSync(stranded)).toBe(false);
    expect(fs.existsSync(manualDir)).toBe(false);
  });

  it("does not claim the pipeline directory is unreachable when a path names it", async () => {
    const shot = writeFile(path.join(SCREENSHOTS_DIR, "report_uuid", "f1.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [shot] },
      referencesNothing,
    );

    expect(result.pipelineDirectoryUnreachable).toBe(false);
  });

  it("does not count an already-missing file as a refusal", async () => {
    // Reports generated before the mounted disk existed have a pdf_path
    // pointing at nothing. That is ordinary, not a guard firing, and the
    // distinction matters because a refusal is logged as a warning naming a
    // path somebody is expected to go and look at.
    const result = await sweepReportArtifacts(
      {
        reportId: 5,
        pdfPath: path.join(PDFS_DIR, "never_written.pdf"),
        screenshotPaths: [path.join(SCREENSHOTS_DIR, "report_x", "gone.jpg")],
      },
      referencesNothing,
    );

    expect(result.refused).toEqual([]);
    expect(result.removedFiles).toEqual([]);
  });
});

describe("containment, which is the whole reason this module exists", () => {
  it("refuses a pdf_path outside the PDF directory, and leaves the file alone", async () => {
    const outsider = writeFile(path.join(tempDir, "not-ours.pdf"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: outsider, screenshotPaths: [] },
      referencesNothing,
    );

    expect(result.refused).toEqual([
      { path: outsider, reason: "outside-pdfs-dir" },
    ]);
    // The assertion that matters. A refusal recorded while the file was
    // removed anyway would pass a test that only read the result object.
    expect(fs.existsSync(outsider)).toBe(true);
  });

  it("refuses a screenshot_path outside the screenshots directory", async () => {
    const outsider = writeFile(path.join(tempDir, "elsewhere", "photo.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [outsider] },
      referencesNothing,
    );

    expect(result.refused).toEqual([
      { path: outsider, reason: "outside-screenshots-dir" },
    ]);
    expect(fs.existsSync(outsider)).toBe(true);
    expect(fs.existsSync(path.dirname(outsider))).toBe(true);
  });

  it("refuses a stored path that climbs out with ..", async () => {
    // Built by CONCATENATION, never path.join. This is the trap: path.join
    // normalises, so `path.join(SCREENSHOTS_DIR, "..", "videos", f)` hands the
    // function a string with no traversal left in it, and the test measures
    // nothing. The first version of this test did exactly that, and a mutant
    // that dropped path.resolve from the guard survived it.
    //
    // With the traversal actually present, a containment check written against
    // the RAW string passes the prefix test, returns the raw path, and fs
    // resolves it at the syscall. That is a delete in the parent directory.
    const victim = writeFile(path.join(UPLOADS_DIR, "videos", "keep-me.mp4"));
    const traversal =
      SCREENSHOTS_DIR +
      path.sep +
      ".." +
      path.sep +
      "videos" +
      path.sep +
      "keep-me.mp4";

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [traversal] },
      referencesNothing,
    );

    expect(result.refused).toEqual([
      { path: traversal, reason: "outside-screenshots-dir" },
    ]);
    expect(fs.existsSync(victim)).toBe(true);
  });

  it("refuses a sibling directory whose name merely starts with the root's", async () => {
    // The separator in `startsWith(root + path.sep)` is the whole check here,
    // and dropping it is an edit that looks like a simplification. Without it
    // `<uploads>/screenshots-archive` is read as living inside
    // `<uploads>/screenshots`, and both roots are affected: the same spelling
    // guards the PDF directory.
    const nearMissShot = writeFile(
      path.join(UPLOADS_DIR, "screenshots-archive", "report_a", "f1.jpg"),
    );
    const nearMissPdf = writeFile(
      path.join(UPLOADS_DIR, "pdfs-archive", "report_7.pdf"),
    );

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: nearMissPdf, screenshotPaths: [nearMissShot] },
      referencesNothing,
    );

    expect(result.refused).toEqual([
      { path: nearMissPdf, reason: "outside-pdfs-dir" },
      { path: nearMissShot, reason: "outside-screenshots-dir" },
    ]);
    expect(fs.existsSync(nearMissPdf)).toBe(true);
    expect(fs.existsSync(nearMissShot)).toBe(true);
    expect(fs.existsSync(path.dirname(nearMissShot))).toBe(true);
  });

  it("never removes the screenshots root itself", async () => {
    // The catastrophic case, and the reason the directory rule is "a DIRECT
    // child" rather than "the containing directory". A screenshot stored one
    // level up nominates the entire screenshots tree, and removing it would
    // destroy every other report's frames in the product.
    const loose = writeFile(path.join(SCREENSHOTS_DIR, "loose.jpg"));
    const otherReport = writeFile(
      path.join(SCREENSHOTS_DIR, "report_someone-else", "f1.jpg"),
    );

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [loose] },
      referencesNothing,
    );

    // Its own file is fair game: it belonged to the deleted report.
    expect(fs.existsSync(loose)).toBe(false);
    expect(result.refused).toEqual([
      { path: path.resolve(SCREENSHOTS_DIR), reason: "not-a-direct-child" },
    ]);
    expect(fs.existsSync(otherReport)).toBe(true);
    expect(fs.existsSync(SCREENSHOTS_DIR)).toBe(true);
  });

  it("refuses a nested directory that is not a direct child", async () => {
    const nested = path.join(SCREENSHOTS_DIR, "report_a", "sub");
    const shot = writeFile(path.join(nested, "f1.jpg"));
    const sibling = writeFile(path.join(SCREENSHOTS_DIR, "report_a", "f0.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [shot] },
      referencesNothing,
    );

    expect(result.removedFiles).toEqual([shot]);
    expect(result.refused).toEqual([
      { path: nested, reason: "not-a-direct-child" },
    ]);
    // The parent was never a candidate, so nothing walked up to it.
    expect(fs.existsSync(sibling)).toBe(true);
  });

  it("does not follow a symlink standing where a directory should be", async () => {
    // The escape a lexical containment check cannot see, and the one this
    // module shipped with. `<screenshots>/report_link/keep.txt` resolves to a
    // string inside the tree; unlink then follows the link and removes a file
    // that was never ours.
    //
    // The first version of this test asserted the removal as CORRECT, with a
    // comment calling it the honest outcome because it was the path the report
    // had stored. That is exactly backwards, and cross-model review caught the
    // comment rather than the code. Both assertions below are inverted from
    // what they used to say.
    const victimDir = path.join(tempDir, "precious");
    const victim = writeFile(path.join(victimDir, "keep.txt"));
    const link = path.join(SCREENSHOTS_DIR, "report_link");
    fs.symlinkSync(victimDir, link, "dir");

    const result = await sweepReportArtifacts(
      {
        reportId: 5,
        pdfPath: null,
        screenshotPaths: [path.join(link, "keep.txt")],
      },
      referencesNothing,
    );

    expect(result.refused).toEqual([
      { path: path.join(link, "keep.txt"), reason: "outside-screenshots-dir" },
    ]);
    expect(result.removedFiles).toEqual([]);
    expect(fs.existsSync(victim)).toBe(true);
    expect(fs.readdirSync(victimDir)).toEqual(["keep.txt"]);
    expect(fs.existsSync(link)).toBe(true);
  });

  it("refuses a link out of the tree even when it looks innocent", async () => {
    // The other half of realpathing both sides, and the half that would fail
    // silently in production rather than loudly in a test. On Render DATA_DIR
    // is a mounted disk. Resolving only the candidate would put every genuine
    // screenshot outside a root that had not been resolved, so the sweep would
    // refuse everything, leave the whole disk filling up, and still answer 204.
    const realDir = fs.mkdtempSync(path.join(tempDir, "real-"));
    const linkedDir = path.join(SCREENSHOTS_DIR, "report_via_link");
    fs.symlinkSync(realDir, linkedDir, "dir");
    const shot = writeFile(path.join(realDir, "f1.jpg"));

    const result = await sweepReportArtifacts(
      {
        reportId: 5,
        pdfPath: null,
        screenshotPaths: [path.join(linkedDir, "f1.jpg")],
      },
      referencesNothing,
    );

    // Refused, because the link points OUT of the tree: this is the same
    // hazard as the test above, seen from the direction where it looks
    // innocent. What the pair proves together is that the decision is made on
    // where the bytes really are, not on how the path is spelled.
    expect(result.refused).toHaveLength(1);
    expect(fs.existsSync(shot)).toBe(true);
  });
});

describe("an artifact another report still points at", () => {
  it("is left alone, file by file, not only directory by directory", async () => {
    // Nothing produces a shared file today: pdf_path is built from the report
    // id, and screenshots live under a directory minted per run. Neither column
    // has a unique index, so those are conventions rather than guarantees, and
    // this module already declines to trust the same conventions one level up.
    const pdf = writeFile(path.join(PDFS_DIR, "report_7.pdf"));
    const dir = path.join(SCREENSHOTS_DIR, "report_a");
    const shot = writeFile(path.join(dir, "f1.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: pdf, screenshotPaths: [shot] },
      {
        isDirectoryStillReferenced: async () => false,
        isFileStillReferenced: async () => true,
      },
    );

    expect(result.removedFiles).toEqual([]);
    expect(result.refused).toEqual([
      { path: pdf, reason: "still-referenced" },
      { path: shot, reason: "still-referenced" },
    ]);
    expect(fs.existsSync(pdf)).toBe(true);
    expect(fs.existsSync(shot)).toBe(true);
  });

  it("is asked about by its resolved path, not the raw stored one", async () => {
    // The query compares strings, so handing it a path the database could
    // never match would make the check a no-op that always answers false.
    const dir = path.join(SCREENSHOTS_DIR, "report_b");
    const shot = writeFile(path.join(dir, "f1.jpg"));
    const isFileStillReferenced = vi.fn(async () => false);

    await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [shot] },
      { isDirectoryStillReferenced: async () => false, isFileStillReferenced },
    );

    expect(isFileStillReferenced).toHaveBeenCalledWith(shot);
  });
});

describe("guards that only fire on a shape the happy path never reaches", () => {
  it("refuses a link that stays INSIDE the tree but points at another report", async () => {
    // The escape containment cannot see, because it never leaves the root.
    // `<screenshots>/report_link` pointing at `<screenshots>/report_victim`
    // passes every containment check, and then both reference predicates
    // compare the LEXICAL path against the database, where the victim's rows
    // hold their own directory. Both answer "free" and a live report's
    // screenshot is unlinked. Demonstrated by the security specialist against
    // the version before this check existed.
    const victimDir = path.join(SCREENSHOTS_DIR, "report_victim");
    const victim = writeFile(path.join(victimDir, "frame_1.jpg"));
    const link = path.join(SCREENSHOTS_DIR, "report_link");
    fs.symlinkSync(victimDir, link, "dir");

    const stored = path.join(link, "frame_1.jpg");
    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [stored] },
      referencesNothing,
    );

    expect(result.refused).toEqual([
      { path: stored, reason: "resolves-elsewhere" },
    ]);
    expect(result.removedFiles).toEqual([]);
    expect(fs.existsSync(victim)).toBe(true);
    expect(fs.existsSync(victimDir)).toBe(true);
  });

  it("keeps a MIXED directory when one of its files was refused", async () => {
    // The only shape the directory veto is for, and the shape the file-level
    // test does NOT reach. When every file in a directory is refused, the
    // directory is never a candidate at all and the veto is redundant. It earns
    // its place here: one file removed, one refused, so the directory becomes a
    // candidate AND must not be taken.
    const dir = path.join(SCREENSHOTS_DIR, "report_mixed");
    const mine = writeFile(path.join(dir, "mine.jpg"));
    const theirs = writeFile(path.join(dir, "theirs.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [mine, theirs] },
      {
        isDirectoryStillReferenced: async () => false,
        isFileStillReferenced: async (file) => file === theirs,
      },
    );

    expect(result.removedFiles).toEqual([mine]);
    expect(result.refused).toEqual([
      { path: theirs, reason: "still-referenced" },
    ]);
    expect(result.removedDirectories).toEqual([]);
    expect(fs.existsSync(theirs)).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("keeps the directory when a removal FAILED, and says so", async () => {
    // The refusal that used to be recorded and then ignored. `unlink` on a
    // directory fails with EISDIR, the path was pushed as removal-failed, and
    // the recursive removal took it anyway one loop later with force:true
    // swallowing the complaint. The log said the sweep had left artifacts on
    // disk while it had removed them. Any errno that leaves the file in place
    // reaches the same outcome.
    const dir = path.join(SCREENSHOTS_DIR, "report_eisdir");
    const stored = path.join(dir, "subdir");
    fs.mkdirSync(stored, { recursive: true });
    const inside = writeFile(path.join(stored, "kept.jpg"));

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [stored] },
      referencesNothing,
    );

    expect(result.refused).toHaveLength(1);
    expect(result.refused[0].path).toBe(stored);
    expect(result.refused[0].reason).toBe("removal-failed");
    expect(result.refused[0].detail).toMatch(/EISDIR/);
    expect(result.removedDirectories).toEqual([]);
    // The assertion the old version failed: refused means still there.
    expect(fs.existsSync(stored)).toBe(true);
    expect(fs.existsSync(inside)).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("survives a stored path whose parent is a plain file", async () => {
    // Asserted for what it actually guarantees, not for the branch it looks
    // like it should reach. `unlink` fails ENOTDIR, the path is refused, the
    // refusal vetoes the directory, and nothing is destroyed. It never reaches
    // the `not-a-real-directory` check, which is why that branch is documented
    // in the source as unreachable rather than tested here.
    const impostor = writeFile(path.join(SCREENSHOTS_DIR, "report_file"));
    const stored = path.join(impostor, "f1.jpg");

    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [stored] },
      referencesNothing,
    );

    expect(result.refused).toHaveLength(1);
    expect(result.refused[0].reason).toBe("removal-failed");
    expect(result.removedDirectories).toEqual([]);
    expect(fs.existsSync(impostor)).toBe(true);
    expect(fs.readFileSync(impostor, "utf8")).toBe("x");
  });
});

describe("a directory another report still points into", () => {
  it("is left alone, with its own files already gone", async () => {
    const shared = path.join(SCREENSHOTS_DIR, "report_shared");
    const mine = writeFile(path.join(shared, "mine.jpg"));
    const theirs = writeFile(path.join(shared, "theirs.jpg"));

    const isDirectoryStillReferenced = vi.fn(async () => true);
    const result = await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: [mine] },
      { isDirectoryStillReferenced, isFileStillReferenced: async () => false },
    );

    expect(isDirectoryStillReferenced).toHaveBeenCalledWith(shared);
    expect(result.refused).toEqual([
      { path: shared, reason: "still-referenced" },
    ]);
    expect(fs.existsSync(mine)).toBe(false);
    expect(fs.existsSync(theirs)).toBe(true);
  });

  it("is asked about exactly once even when several findings share it", async () => {
    const dir = path.join(SCREENSHOTS_DIR, "report_many");
    const shots = ["a", "b", "c"].map((n) =>
      writeFile(path.join(dir, `${n}.jpg`)),
    );

    const isDirectoryStillReferenced = vi.fn(async () => false);
    await sweepReportArtifacts(
      { reportId: 5, pdfPath: null, screenshotPaths: shots },
      { isDirectoryStillReferenced, isFileStillReferenced: async () => false },
    );

    // A per-finding query would be three round trips to answer one question,
    // on a route already holding a report's worth of work.
    expect(isDirectoryStillReferenced).toHaveBeenCalledTimes(1);
  });
});
