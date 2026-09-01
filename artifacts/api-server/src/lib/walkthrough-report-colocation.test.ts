import { describe, expect, it } from "vitest";
import { walkthroughRelativePath } from "./walkthrough-archive";
import { dropboxRelativePdfPath } from "./dropbox-sync-runner";

/**
 * THE INVARIANT THIS CARD CREATED, pinned in the only place that can see both
 * halves of it.
 *
 * The walkthrough and the report PDF are now written into ONE jobsite folder,
 * by two generators that live in two modules and know nothing about each other.
 * `walkthroughRelativePath` is called at job finalise; `dropboxRelativePdfPath`
 * is called by the delivery sweeper minutes later. Nothing in the type system,
 * and nothing in either module's own tests, notices if one of them changes how
 * it builds a folder name.
 *
 * Two properties, and they fail in opposite directions:
 *
 *   - the FOLDERS must be equal, or the two artifacts silently land in two
 *     folders and the client sees a report with no footage and a stray folder
 *     with footage and no report;
 *   - the FILENAMES must never be equal, or the second writer collides with the
 *     first. Dropbox `mode: add` turns that into a refused upload rather than
 *     lost footage, so it is loud, but only because the collision is impossible
 *     in the first place. Before this card the two lived in different trees and
 *     neither property was a safety property at all.
 *
 * `walkthrough-archive.ts` argues the non-collision in prose, in a comment. This
 * is that argument as an assertion.
 */
describe("the walkthrough and its report share one folder", () => {
  /**
   * Hand-written rather than driven from a shared constant, deliberately. Two
   * generators compared against each other agree by construction the moment
   * somebody refactors them onto a common helper, and the test would go on
   * passing while both were wrong together. The literal names are what let a
   * reader check the answer.
   */
  const cases = [
    ["an ordinary name", "Willow Bend", "willow-bend-4"],
    // `obrien-sons`, ONE dash, not two. The apostrophe, the ampersand and the
    // bang are stripped first, which leaves a RUN of whitespace where the
    // ampersand was, and `\s+` collapses a run to a single dash. Writing this
    // literal by hand is what caught the wrong assumption; deriving it from the
    // generator would have agreed with whatever the generator did.
    [
      "a name with punctuation the slug strips",
      "O'Brien & Sons!",
      "obrien-sons-4",
    ],
    ["a name that slugifies to nothing", "中文", "project-4"],
    ["an empty name", "", "project-4"],
    ["a null name", null, "project-4"],
  ] as const;

  it.each(cases)(
    "puts both artifacts in one folder for %s",
    (_why, projectName, expectedFolder) => {
      const pdf = dropboxRelativePdfPath(7, 4, projectName);
      const walkthrough = walkthroughRelativePath(
        7,
        4,
        projectName,
        "clip.mov",
      );

      const pdfFolder = pdf.slice(0, pdf.indexOf("/"));
      const walkthroughFolder = walkthrough.slice(0, walkthrough.indexOf("/"));

      // The literal is the real assertion. Comparing the two to each other alone
      // would pass if both generators changed the same way.
      expect(pdfFolder).toBe(expectedFolder);
      expect(walkthroughFolder).toBe(expectedFolder);
    },
  );

  /**
   * DRIVEN THROUGH AN UNRECOGNISED CONTAINER, and that is the whole test.
   *
   * A mutation battery deleted `-walkthrough` from the walkthrough stem and not
   * one of these cases went red, because every fixture passed `clip.mov`: the
   * names differed by `.mov` against `.pdf` whatever the stem did. An upload
   * `videoExtensionOf` does not recognise produces a name with NO extension, so
   * the stem is the only thing keeping the two apart, which is the property this
   * test claims to hold.
   */
  it.each(cases)(
    "gives the two artifacts different filenames for %s",
    (_why, projectName) => {
      const pdf = dropboxRelativePdfPath(7, 4, projectName);
      const walkthrough = walkthroughRelativePath(
        7,
        4,
        projectName,
        "clip.heic",
      );
      expect(walkthrough).not.toContain(".");
      expect(walkthrough).not.toBe(pdf);
      expect(walkthrough.slice(walkthrough.indexOf("/"))).not.toBe(
        pdf.slice(pdf.indexOf("/")),
      );
      // And the extension is not what is doing the work: strip the PDF's and
      // they must still differ.
      expect(walkthrough).not.toBe(pdf.replace(/\.pdf$/, ""));
    },
  );

  /**
   * THE ONE CASE WHERE A COLLISION WOULD BE PLAUSIBLE, and the reason the
   * filename half of this is worth asserting rather than reasoning about.
   *
   * An upload whose container `videoExtensionOf` does not recognise produces a
   * walkthrough name with NO extension. If the stem suffix were ever dropped,
   * that name and the PDF's stem would differ only by `.pdf`, which is exactly
   * the kind of near-miss a reader talks themselves out of.
   */
  it("keeps them apart even when the walkthrough has no extension at all", () => {
    const pdf = dropboxRelativePdfPath(7, 4, "Willow Bend");
    const walkthrough = walkthroughRelativePath(
      7,
      4,
      "Willow Bend",
      "clip.heic",
    );
    expect(walkthrough).toBe("willow-bend-4/willow-bend-report-7-walkthrough");
    expect(pdf).toBe("willow-bend-4/willow-bend-report-7.pdf");
    expect(walkthrough).not.toBe(pdf);
  });

  /**
   * TWO REPORTS FOR ONE JOBSITE land in the same folder and must not collide
   * with each other either. The report id is in both stems for this reason, and
   * a folder shared with the PDFs makes it a property of six files rather than
   * of two.
   */
  it("keeps two reports for one jobsite apart inside the shared folder", () => {
    const names = [
      dropboxRelativePdfPath(7, 4, "Willow Bend"),
      dropboxRelativePdfPath(8, 4, "Willow Bend"),
      walkthroughRelativePath(7, 4, "Willow Bend", "clip.mov"),
      walkthroughRelativePath(8, 4, "Willow Bend", "clip.mov"),
    ];
    expect(new Set(names).size).toBe(names.length);
    // All four in one folder, which is what makes the uniqueness above matter.
    expect(new Set(names.map((n) => n.slice(0, n.indexOf("/")))).size).toBe(1);
  });

  /**
   * TWO JOBSITES THAT SHARE A NAME stay in separate folders. `projects.name`
   * has no unique constraint and is free text from a project manager, so
   * "Willow Bend" twice is two real sites often enough to matter. Both
   * generators carry the project id for this, and now they have to carry it
   * the same way.
   */
  it("keeps two jobsites with one name in separate folders, on both sides", () => {
    expect(dropboxRelativePdfPath(7, 4, "Willow Bend")).not.toBe(
      dropboxRelativePdfPath(7, 5, "Willow Bend"),
    );
    expect(walkthroughRelativePath(7, 4, "Willow Bend", "clip.mov")).not.toBe(
      walkthroughRelativePath(7, 5, "Willow Bend", "clip.mov"),
    );
  });
});
