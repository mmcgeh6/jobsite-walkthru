import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// Set BEFORE the dynamic import below: storage-paths.ts reads DATA_DIR at
// module scope and mkdirs from it, so a static import would bind the real
// working directory and this suite would remove files from a developer's
// checkout. The pattern is copied from ensure-fresh-pdf.test.ts.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "report-artifacts-"));
process.env.DATA_DIR = tempDir;

const { sweepReportArtifacts } = await import("./report-artifacts");
const { PDFS_DIR, SCREENSHOTS_DIR, UPLOADS_DIR } =
  await import("./storage-paths");

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Nothing survives unless a test says so. */
const referencesNothing = { isStillReferenced: async () => false };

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
      { pdfPath: pdf, screenshotPaths: [shot] },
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
      { pdfPath: null, screenshotPaths: [fromVideo, fromPhone] },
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
      { pdfPath: null, screenshotPaths: [null, null] },
      referencesNothing,
    );

    expect(result).toEqual({
      removedFiles: [],
      removedDirectories: [],
      refused: [],
    });
  });

  it("does not count an already-missing file as a refusal", async () => {
    // Reports generated before the mounted disk existed have a pdf_path
    // pointing at nothing. That is ordinary, not a guard firing, and the
    // distinction matters because a refusal is logged as a warning naming a
    // path somebody is expected to go and look at.
    const result = await sweepReportArtifacts(
      {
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
      { pdfPath: outsider, screenshotPaths: [] },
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
      { pdfPath: null, screenshotPaths: [outsider] },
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
      { pdfPath: null, screenshotPaths: [traversal] },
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
      { pdfPath: nearMissPdf, screenshotPaths: [nearMissShot] },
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
      { pdfPath: null, screenshotPaths: [loose] },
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
      { pdfPath: null, screenshotPaths: [shot] },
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
    const victimDir = path.join(tempDir, "precious");
    const victim = writeFile(path.join(victimDir, "keep.txt"));
    const link = path.join(SCREENSHOTS_DIR, "report_link");
    fs.symlinkSync(victimDir, link, "dir");

    const result = await sweepReportArtifacts(
      { pdfPath: null, screenshotPaths: [path.join(link, "keep.txt")] },
      referencesNothing,
    );

    expect(result.refused).toContainEqual({
      path: link,
      reason: "not-a-real-directory",
    });
    expect(fs.existsSync(link)).toBe(true);
    expect(fs.existsSync(victimDir)).toBe(true);
    // The file itself is unlinked THROUGH the symlink, which is the honest
    // outcome: it is the path the deleted report stored. What must not happen
    // is the recursive removal of everything else behind the link.
    expect(fs.existsSync(victim)).toBe(false);
    expect(fs.readdirSync(victimDir)).toEqual([]);
  });
});

describe("a directory another report still points into", () => {
  it("is left alone, with its own files already gone", async () => {
    const shared = path.join(SCREENSHOTS_DIR, "report_shared");
    const mine = writeFile(path.join(shared, "mine.jpg"));
    const theirs = writeFile(path.join(shared, "theirs.jpg"));

    const isStillReferenced = vi.fn(async () => true);
    const result = await sweepReportArtifacts(
      { pdfPath: null, screenshotPaths: [mine] },
      { isStillReferenced },
    );

    expect(isStillReferenced).toHaveBeenCalledWith(shared);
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

    const isStillReferenced = vi.fn(async () => false);
    await sweepReportArtifacts(
      { pdfPath: null, screenshotPaths: shots },
      { isStillReferenced },
    );

    // A per-finding query would be three round trips to answer one question,
    // on a route already holding a report's worth of work.
    expect(isStillReferenced).toHaveBeenCalledTimes(1);
  });
});
