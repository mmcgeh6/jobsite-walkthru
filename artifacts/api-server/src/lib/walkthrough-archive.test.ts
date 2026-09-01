import { beforeEach, describe, expect, it, vi } from "vitest";
import path from "path";
import fs from "fs/promises";
import os from "os";
import {
  archiveWalkthrough,
  ARCHIVE_DEADLINE_MS,
  isWalkthroughArchiveRunning,
  isWalkthroughFilename,
  joinVideoPath,
  setWalkthroughArchiveDestination,
  walkthroughRelativePath,
  type WalkthroughArchiveDestination,
} from "./walkthrough-archive";
import { VIDEOS_DIR } from "./storage-paths";
import {
  MAX_WALKTHROUGH_BYTES,
  VIDEO_EXTENSION_MIME_TYPES,
} from "@workspace/video-upload";

// MOCKED so the escalation can be asserted at all. Nothing else in
// `artifacts/api-server/src` mocks this module, so there was no precedent and no
// coverage: the record-failure branch ran the real `captureJobError` with
// nothing watching, and deleting the call survived a mutation battery.
vi.mock("./observability", () => ({ captureJobError: vi.fn() }));

const silentLog = { warn: vi.fn(), info: vi.fn() };

/**
 * A real file inside VIDEOS_DIR, because `containedIn` realpaths the parent and
 * a fabricated path answers `absent` rather than `inside`. The guard being
 * exercised is the point of most of this file, so stubbing it away would leave
 * every assertion below testing a path the product never takes.
 */
async function withVideoFile<T>(
  run: (videoPath: string) => Promise<T>,
): Promise<T> {
  await fs.mkdir(VIDEOS_DIR, { recursive: true });
  const videoPath = path.join(
    VIDEOS_DIR,
    `archive-test-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  await fs.writeFile(videoPath, "not really a video");
  try {
    return await run(videoPath);
  } finally {
    await fs.rm(videoPath, { force: true });
  }
}

/**
 * What a real `uploadLargeFile` returns: the size plus the fence the retention
 * purge deletes by. The fence is not decoration in a fixture, because
 * `archiveWalkthrough` records it and a row without one can never be purged.
 */
function uploaded(sizeBytes: number) {
  return {
    sizeBytes,
    id: "id:abc123",
    rev: "0123456789ab",
    pathRoot: '{".tag":"root","root":"3232789171"}',
  };
}

function uploaderSpy(calls: string[]) {
  return {
    ensureFolder: vi.fn(async () => {
      calls.push("ensureFolder");
    }),
    uploadLargeFile: vi.fn(async () => {
      calls.push("uploadLargeFile");
      return uploaded(1234);
    }),
  };
}

function destinationFor(
  upload: WalkthroughArchiveDestination["upload"],
): WalkthroughArchiveDestination {
  return { videoFolder: "/Site Visit Videos", upload };
}

/**
 * `describeFolderCollision` and its eight tests were deleted here, not disabled,
 * and the reason belongs beside the tests that replaced them.
 *
 * That guard refused to arm the archiver when the video folder was, contained,
 * or sat inside `DROPBOX_ROOT_FOLDER`, because a general contractor reads the
 * reports folder. Filing the walkthrough beside its report is now the
 * requirement, so the guard went with its premise. An inverted version would
 * only leave a reader an argument for putting it back.
 *
 * What it also did, without being written for it, was give the retention purge a
 * second and independent reason to believe a row was safe to delete: a report
 * PDF could not be inside a video-only folder. `isWalkthroughFilename` replaces
 * THAT half, and these are its tests.
 *
 * The one thing worth keeping is not lost. The NFC normalisation inside
 * `normaliseDropboxFolder` was pinned by the Unicode case above, and it is still
 * pinned, in both directions, by `pathIsInsideVideoFolder`'s tests in
 * `walkthrough-purge.test.ts`.
 */
describe("isWalkthroughFilename", () => {
  /**
   * THE POSITIVE CONTROL, and it comes first because without it every refusal
   * below is equally satisfied by a guard that returns false unconditionally.
   * Such a guard would stop the purge deleting anything at all, for ever, and
   * would look exactly like a clean run: worse than the corruption it exists to
   * catch, and invisible.
   *
   * Driven through the REAL generator over every extension the closure admits,
   * so the accepted set cannot drift from the emitted set. `videoExtensionOf` is
   * the same closure `walkthroughRelativePath` calls, which is the point: a
   * container added to `@workspace/video-upload` becomes archivable and
   * purgeable on the same day, with no second list to remember.
   */
  it.each(Object.keys(VIDEO_EXTENSION_MIME_TYPES))(
    "accepts what the archiver writes for a .%s upload",
    (extension) => {
      const relative = walkthroughRelativePath(
        7,
        4,
        "Willow Bend",
        `clip.${extension}`,
      );
      expect(isWalkthroughFilename(`/Site Visits/${relative}`)).toBe(true);
    },
  );

  /**
   * THE OTHER SHAPE THE GENERATOR EMITS, and the one a single fixture misses.
   * `walkthroughRelativePath` appends an extension only when `videoExtensionOf`
   * recognised one, so an upload the closure does not know produces a name with
   * no extension at all. A guard written as "ends in a known video extension"
   * refuses that, and the purge would skip real archives for ever while every
   * other test in this file stayed green.
   */
  it("accepts the extensionless name an unrecognised container produces", () => {
    const relative = walkthroughRelativePath(7, 4, "Willow Bend", "clip.heic");
    expect(relative).toBe("willow-bend-4/willow-bend-report-7-walkthrough");
    expect(isWalkthroughFilename(`/Site Visits/${relative}`)).toBe(true);
  });

  it("accepts the name a project that slugifies to nothing produces", () => {
    const relative = walkthroughRelativePath(7, 4, "中文", "clip.mov");
    expect(relative).toBe("project-4/report-7-walkthrough.mov");
    expect(isWalkthroughFilename(`/Site Visits/${relative}`)).toBe(true);
  });

  /**
   * THE ACCEPTANCE CRITERION, and the reason this function exists at all.
   *
   * Written as LITERAL paths rather than driven through
   * `dropboxRelativePdfPath`, deliberately. A refusal derived from the same
   * generator it is meant to exclude tells you only that two pieces of code
   * agree; writing the PDF's real shape out by hand is what lets a reader see
   * that the thing being refused is a report.
   */
  it.each([
    ["a report PDF in the same jobsite folder", "willow-bend-report-7.pdf"],
    ["a report PDF with no project name", "report-7.pdf"],
    ["a PDF named to look like a walkthrough", "report-7-walkthrough.pdf"],
    ["a name that merely contains the word", "walkthrough-notes.txt"],
    ["a screenshot beside the report", "report-7-finding-3.png"],
  ])("refuses %s", (_why, leaf) => {
    expect(isWalkthroughFilename(`/Site Visits/willow-bend-4/${leaf}`)).toBe(
      false,
    );
  });

  // The OUTCOME, not a line. There is deliberately no `name === ""` guard in the
  // function: a battery deleted one and every test stayed green, because the
  // pattern rejects the empty string anyway.
  it.each(["/Site Visits/willow-bend-4/", "/", ""])(
    "refuses %o, which names no leaf",
    (p) => {
      expect(isWalkthroughFilename(p)).toBe(false);
    },
  );

  /**
   * THE CASE FOLD, pinned directly.
   *
   * A mutation battery deleted `.toLowerCase()` and every test survived, while
   * the comment beside it claimed no test could reach it. That was wrong: the
   * function is exported and takes a string, so an upper-cased name reaches it
   * whatever the emitter produces. `videoExtensionOf` lower-cases what it
   * RETURNS, so the stem is sliced correctly and arrives still upper-cased,
   * which is exactly the input the fold exists for.
   *
   * The failure direction is why it matters: without the fold this is a real
   * archive refused for ever, counted as malformed, never purged.
   */
  it.each([
    "WILLOW-BEND-REPORT-7-WALKTHROUGH.MOV",
    "Willow-Bend-Report-7-Walkthrough.mov",
    "willow-bend-REPORT-7-walkthrough",
  ])("accepts %o, because Dropbox does not distinguish case", (leaf) => {
    expect(isWalkthroughFilename(`/Site Visits/willow-bend-4/${leaf}`)).toBe(
      true,
    );
  });

  /**
   * ON THE WHOLE TAIL, never a substring search. This repository has already
   * recorded a guard written as a search for something good being satisfied by
   * any value that merely contains it, and these are that shape exactly: a naive
   * `name.includes("-walkthrough")` accepts every one of them.
   */
  it.each([
    "report-7-walkthrough-notes.pdf",
    "report-7-walkthrough.mov.pdf",
    "a-walkthrough-summary.docx",
  ])("refuses %o, which a substring test would accept", (leaf) => {
    expect(leaf).toContain("-walkthrough");
    expect(isWalkthroughFilename(`/Site Visits/willow-bend-4/${leaf}`)).toBe(
      false,
    );
  });

  /**
   * THE SHAPES A BARE `endsWith("-walkthrough")` ACCEPTED, and the reason the
   * rule requires the report id rather than only the word.
   *
   * The third one is why this is not a tidiness fix. `files/delete_v2` is
   * RECURSIVE on a folder, so a row whose id named a folder ending
   * `-walkthrough` would have taken the whole jobsite folder and the delivered
   * report with it. Dropbox refusing `parent_rev` on a folder is what actually
   * stopped that, one layer away in another file; this closes it here too.
   */
  it.each([
    ["a stem that is only the suffix", "-walkthrough.mov"],
    ["a name with no report id", "site-1-walkthrough.mov"],
    ["a jobsite folder that ends in the word", "deliverables-walkthrough"],
    ["a PDF stem wearing the suffix", "x.pdf-walkthrough"],
    ["a non-numeric report id", "report-seven-walkthrough.mov"],
  ])("refuses %s", (_why, leaf) => {
    expect(isWalkthroughFilename(`/Site Visits/willow-bend-4/${leaf}`)).toBe(
      false,
    );
  });

  /**
   * A HOMOGLYPH DROPBOX WOULD STORE AS THE ORDINARY LETTER, and the reason this
   * function normalises rather than only case-folding.
   *
   * U+212A KELVIN SIGN has a canonical SINGLETON decomposition to an ordinary
   * `K`, so NFC rewrites it, and Dropbox normalises stored paths to NFC. The two
   * spellings are therefore ONE file in the client's account, and accepting the
   * Kelvin form is correct rather than lax: refusing it would strand a real
   * archive that Dropbox had quietly renamed on the way in.
   *
   * The pair is the assertion. Before normalisation the strings differ; after it
   * they are the same name, which is what any comparison against Dropbox has to
   * agree with. `normaliseDropboxFolder` has folded NFC since it was written and
   * this function did not, which is the asymmetry being closed.
   */
  it("treats a Kelvin sign as the ordinary k Dropbox would store", () => {
    const kelvin = "willow-bend-report-7-walKthrough.mov";
    const ordinary = "willow-bend-report-7-walkthrough.mov";
    expect(kelvin).not.toBe(ordinary);
    expect(kelvin.normalize("NFC").toLowerCase()).toBe(ordinary);
    expect(isWalkthroughFilename(`/Site Visits/willow-bend-4/${kelvin}`)).toBe(
      true,
    );
  });

  /**
   * `videoExtensionOf` trims before matching and this slices by the length of
   * what it returns, so reading two different strings cut `mov ` off the end and
   * left the dot on the stem. It failed CLOSED, refusing a real archive rather
   * than admitting a bad one, which is the only reason it was not urgent.
   */
  it.each([" ", "\n", "\t"])(
    "accepts a real name carrying a trailing %o",
    (space) => {
      expect(
        isWalkthroughFilename(
          `/Site Visits/willow-bend-4/willow-bend-report-7-walkthrough.mov${space}`,
        ),
      ).toBe(true);
    },
  );

  /**
   * The extension is stripped by LENGTH, through the same closure that wrote it,
   * and `videoExtensionOf` lower-cases what it returns. So a name the phone
   * supplied in upper case, which Dropbox preserves, still resolves to the right
   * stem. Stripping by a lower-cased comparison instead would leave `.MOV` on
   * the stem and refuse a real archive.
   */
  it("accepts an upper-case extension, which a phone supplies and Dropbox keeps", () => {
    expect(
      isWalkthroughFilename(
        "/Site Visits/willow-bend-4/report-7-walkthrough.MOV",
      ),
    ).toBe(true);
  });
});

describe("walkthroughRelativePath", () => {
  it("carries the project id in the folder, so two jobsites with one name stay apart", () => {
    const a = walkthroughRelativePath(7, 11, "Willow Bend", "clip.mp4");
    const b = walkthroughRelativePath(8, 12, "willow bend", "clip.mp4");
    expect(a).toBe("willow-bend-11/willow-bend-report-7-walkthrough.mp4");
    expect(b).toBe("willow-bend-12/willow-bend-report-8-walkthrough.mp4");
    expect(a.split("/")[0]).not.toBe(b.split("/")[0]);
  });

  it("falls back to the id alone when nothing survives slugifying", () => {
    expect(walkthroughRelativePath(3, 5, "日本語", "clip.mov")).toBe(
      "project-5/report-3-walkthrough.mov",
    );
  });

  // The closure `video-upload` owns. A private list here would drift from the
  // upload gate, and the direction it drifts is a container we declare and
  // cannot read.
  it("takes the extension only from the shared accepted set", () => {
    expect(walkthroughRelativePath(1, 2, "Site", "a.MOV")).toMatch(/\.mov$/);
    expect(walkthroughRelativePath(1, 2, "Site", "a.mkv")).toBe(
      "site-2/site-report-1-walkthrough",
    );
    expect(walkthroughRelativePath(1, 2, "Site", "no-extension")).toBe(
      "site-2/site-report-1-walkthrough",
    );
  });

  it("bounds the jobsite segment, because Dropbox caps a path component", () => {
    const relative = walkthroughRelativePath(1, 2, "a".repeat(600), "a.mp4");
    for (const segment of relative.split("/")) {
      expect(segment.length).toBeLessThan(255);
    }
  });
});

describe("joinVideoPath", () => {
  it("refuses an empty folder rather than writing to the top of the account", () => {
    expect(() => joinVideoPath("", "x/y.mp4")).toThrow(/top level/);
    expect(() => joinVideoPath("///", "x/y.mp4")).toThrow(/top level/);
  });

  it("produces one absolute path whatever slashes the folder carries", () => {
    expect(joinVideoPath("/Videos/", "site-1/a.mp4")).toBe(
      "/Videos/site-1/a.mp4",
    );
  });
});

describe("archiveWalkthrough", () => {
  const jobsite = async () => ({ projectId: 4, projectName: "Willow Bend" });

  it("uploads, then records, and reports the size the upload returned", async () => {
    await withVideoFile(async (videoPath) => {
      const calls: string[] = [];
      const upload = uploaderSpy(calls);
      const record = vi.fn(async (_row: unknown) => {
        calls.push("record");
      });

      const outcome = await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        {
          destination: destinationFor(upload),
          readJobsite: jobsite,
          record,
          log: silentLog,
        },
      );

      expect(outcome).toBe("archived");
      // AN ORDERED LOG, not a set of "was called" assertions. A membership
      // check passes for record-before-upload, which is the variant that
      // records footage the client does not have.
      expect(calls).toEqual(["ensureFolder", "uploadLargeFile", "record"]);

      // THE FENCE IS RECORDED, and asserted field by field rather than trusted
      // to a docblock. The retention purge deletes by `dropbox_id` and refuses
      // a row without one, so swapping the id and the rev, or dropping the path
      // root, produces a row that is unpurgeable or addressed in the wrong
      // account. Every one of those mutations survived until this assertion
      // existed, because the success check read only the job, report, path and
      // size.
      expect(record.mock.calls[0]![0]).toMatchObject({
        dropboxId: "id:abc123",
        dropboxRev: "0123456789ab",
        dropboxPathRoot: '{".tag":"root","root":"3232789171"}',
      });
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 9,
          reportId: 7,
          dropboxPath:
            "/Site Visit Videos/willow-bend-4/willow-bend-report-7-walkthrough.mp4",
          sizeBytes: 1234,
        }),
      );
    });
  });

  it("creates the jobsite folder, not the file's own path", async () => {
    await withVideoFile(async (videoPath) => {
      const upload = uploaderSpy([]);
      await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        {
          destination: destinationFor(upload),
          readJobsite: jobsite,
          record: async () => {},
          log: silentLog,
        },
      );
      expect(upload.ensureFolder).toHaveBeenCalledWith(
        "/Site Visit Videos/willow-bend-4",
        expect.anything(),
      );
    });
  });

  it("hands the uploader the shared ceiling, so the two gates cannot drift", async () => {
    await withVideoFile(async (videoPath) => {
      const upload = uploaderSpy([]);
      await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        {
          destination: destinationFor(upload),
          readJobsite: jobsite,
          record: async () => {},
          log: silentLog,
        },
      );
      expect(upload.uploadLargeFile).toHaveBeenCalledWith(
        expect.any(String),
        videoPath,
        MAX_WALKTHROUGH_BYTES,
        expect.anything(),
      );
    });
  });

  // THE GUARD, driven with a real path outside the tree. Without it a row
  // naming an arbitrary readable file uploads that file into the client's
  // Dropbox.
  it("refuses a video path outside the video directory, and uploads nothing", async () => {
    const outside = path.join(os.tmpdir(), `outside-${process.pid}`);
    await fs.writeFile(outside, "x");
    try {
      const upload = uploaderSpy([]);
      const outcome = await archiveWalkthrough(
        {
          jobId: 9,
          reportId: 7,
          videoPath: outside,
          originalFilename: "clip.mp4",
        },
        {
          destination: destinationFor(upload),
          readJobsite: jobsite,
          record: async () => {},
          log: silentLog,
        },
      );
      expect(outcome).toBe("failed");
      expect(upload.uploadLargeFile).not.toHaveBeenCalled();
      expect(upload.ensureFolder).not.toHaveBeenCalled();
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  /**
   * THE OTHER THREE ANSWERS. `containedIn` reports four kinds, and refusing
   * only `outside` was a real bug in the sibling module, which says so at
   * length. `absent` is an ordinary race with the reclamation sweep;
   * `relocated` is a symlinked DIRECTORY component, which `O_NOFOLLOW` does not
   * cover because it refuses only the final one. Both must refuse, and a
   * battery narrowing the guard to `=== "outside"` walked past a test that
   * drove only a foreign path.
   */
  // A MISSING FILE IS NOT THIS GUARD'S JOB, and finding that out is worth a
  // line. `containedIn` realpaths the PARENT and never inspects the final
  // component, so a path naming nothing inside a real directory answers
  // `inside` and walks straight through here. What refuses it is
  // `openRegularFile` inside the uploader, which is covered in
  // `dropbox-client.test.ts`. Asserting a refusal here would have been an
  // assertion about a path the product does not take.

  it("refuses a walkthrough reached through a linked directory", async () => {
    // THE LINK MUST STAY INSIDE THE TREE. A first version of this pointed at
    // `os.tmpdir()`, which makes the real parent leave the directory entirely
    // and answers `outside` — the one kind a narrowed guard still refuses, so
    // the test passed and the mutation lived. `relocated` is a path whose
    // lexical position inside this directory and whose real position differ,
    // which is a link from one place in the tree to another, and it is the kind
    // `O_NOFOLLOW` cannot help with because it refuses only the final
    // component.
    const victim = path.join(VIDEOS_DIR, `victim-${process.pid}`);
    const link = path.join(VIDEOS_DIR, `inner-${process.pid}`);
    await fs.rm(link, { force: true });
    await fs.rm(victim, { recursive: true, force: true });
    await fs.mkdir(victim, { recursive: true });
    await fs.writeFile(path.join(victim, "x.mp4"), "not really a video");
    await fs.symlink(victim, link, "dir");
    try {
      const upload = uploaderSpy([]);
      const outcome = await archiveWalkthrough(
        {
          jobId: 9,
          reportId: 7,
          videoPath: path.join(link, "x.mp4"),
          originalFilename: "clip.mp4",
        },
        {
          destination: destinationFor(upload),
          readJobsite: jobsite,
          record: async () => {},
          log: silentLog,
        },
      );
      expect(outcome).toBe("failed");
      expect(upload.uploadLargeFile).not.toHaveBeenCalled();
    } finally {
      await fs.rm(link, { force: true });
      await fs.rm(victim, { recursive: true, force: true });
    }
  });

  it("does not record when the upload failed", async () => {
    await withVideoFile(async (videoPath) => {
      const record = vi.fn(async () => {});
      const outcome = await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        {
          destination: destinationFor({
            ensureFolder: async () => {},
            uploadLargeFile: async () => {
              throw new Error("Dropbox is down");
            },
          }),
          readJobsite: jobsite,
          record,
          log: silentLog,
        },
      );
      expect(outcome).toBe("failed");
      expect(record).not.toHaveBeenCalled();
    });
  });

  // The contract the job runner depends on. A throw out of here reaches
  // `drain`'s catch and stalls the queue for every other project manager.
  it("never throws, whatever fails", async () => {
    await withVideoFile(async (videoPath) => {
      await expect(
        archiveWalkthrough(
          { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
          {
            destination: destinationFor({
              ensureFolder: async () => {
                throw new Error("boom");
              },
              uploadLargeFile: async () => uploaded(0),
            }),
            readJobsite: jobsite,
            record: async () => {},
            log: silentLog,
          },
        ),
      ).resolves.toBe("failed");

      await expect(
        archiveWalkthrough(
          { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
          {
            destination: destinationFor(uploaderSpy([])),
            readJobsite: jobsite,
            record: async () => {
              throw new Error("the insert failed");
            },
            log: silentLog,
          },
        ),
      ).resolves.toBe("failed");
    });
  });

  /**
   * THE ONE BRANCH THAT ESCALATES, and the "one" is half the assertion.
   *
   * A mutation battery deleted the `captureJobError` call and every test stayed
   * green: the record-throws path already ran the real function, unmocked, with
   * nothing asserting it. That is the branch where the bytes ARE in the client's
   * Dropbox and no row names them, so nothing automated will ever remove them
   * and a grep is the only trace.
   *
   * The NEGATIVE control is what pins the docblock's actual claim. Every other
   * failure here means the footage was simply not archived, which the module
   * argues for accepting; sending those to Sentry too would bury the one that
   * leaves a file behind in a stream of ordinary outage noise.
   */
  describe("what reaches Sentry", () => {
    // SCOPED TO THIS BLOCK, and required rather than tidy: this file has no
    // global reset, so without it the negative control below would see the
    // positive one's call and fail for a reason that has nothing to do with the
    // branch it is testing.
    beforeEach(async () => {
      const { captureJobError } = await import("./observability");
      vi.mocked(captureJobError).mockClear();
    });

    it("escalates a walkthrough that uploaded and could not be recorded", async () => {
      const { captureJobError } = await import("./observability");
      await withVideoFile(async (videoPath) => {
        await expect(
          archiveWalkthrough(
            { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
            {
              destination: destinationFor(uploaderSpy([])),
              readJobsite: async () => ({
                projectId: 4,
                projectName: "Willow Bend",
              }),
              record: async () => {
                throw new Error("the insert failed");
              },
              log: silentLog,
            },
          ),
        ).resolves.toBe("failed");
      });
      expect(captureJobError).toHaveBeenCalledWith(
        expect.any(Error),
        "walkthrough_archive_record",
        9,
      );
    });

    it("does NOT escalate an upload that never reached Dropbox", async () => {
      const { captureJobError } = await import("./observability");
      await withVideoFile(async (videoPath) => {
        await expect(
          archiveWalkthrough(
            { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
            {
              destination: destinationFor({
                ensureFolder: vi.fn(async () => {}),
                uploadLargeFile: vi.fn(async () => {
                  throw new Error("dropbox is unreachable");
                }),
              }),
              readJobsite: async () => ({
                projectId: 4,
                projectName: "Willow Bend",
              }),
              record: async () => {},
              log: silentLog,
            },
          ),
        ).resolves.toBe("failed");
      });
      expect(captureJobError).not.toHaveBeenCalled();
    });
  });

  it("skips, touching nothing, when no destination is configured", async () => {
    await withVideoFile(async (videoPath) => {
      const upload = uploaderSpy([]);
      const outcome = await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        { destination: null, log: silentLog },
      );
      expect(outcome).toBe("skipped");
      expect(upload.uploadLargeFile).not.toHaveBeenCalled();
    });
  });

  it("does not upload when the report's jobsite cannot be read", async () => {
    await withVideoFile(async (videoPath) => {
      const upload = uploaderSpy([]);
      const outcome = await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        {
          destination: destinationFor(upload),
          readJobsite: async () => null,
          record: async () => {},
          log: silentLog,
        },
      );
      expect(outcome).toBe("failed");
      expect(upload.uploadLargeFile).not.toHaveBeenCalled();
    });
  });

  /**
   * THE PRODUCTION CALL SHAPE, with no `deps` at all.
   *
   * Every other test in this block passes `deps.destination` explicitly, so all
   * of them pass against `const target = deps.destination ?? null`, under which
   * `archiveWalkthrough` called the way `job-runner` calls it, with no deps,
   * always returns "skipped". The feature would ship dead and every suite in
   * the repository would be green.
   */
  it("reads the module's own destination when it is called with no deps", async () => {
    await withVideoFile(async (videoPath) => {
      const calls: string[] = [];
      const upload = uploaderSpy(calls);
      setWalkthroughArchiveDestination(destinationFor(upload));
      try {
        const outcome = await archiveWalkthrough({
          jobId: 9,
          reportId: 7,
          videoPath,
          originalFilename: "clip.mp4",
        });
        // "failed" rather than "archived": with no `readJobsite` dep it reaches
        // the real database read, which is not available here. What matters is
        // that it did NOT answer "skipped", which is the only thing the
        // mutation above can produce.
        expect(outcome).not.toBe("skipped");
      } finally {
        setWalkthroughArchiveDestination(null);
      }
    });
  });

  /**
   * ONE SIGNAL FOR THE WHOLE OPERATION, and that it is a real deadline.
   *
   * `expect.anything()` on the signal, which is what the assertions above use,
   * passes for a fresh `new AbortController().signal` that never fires and for
   * two separate signals that each get the full five minutes. Both make
   * `ARCHIVE_DEADLINE_MS` decorative, and the second doubles the time the job
   * queue can be held.
   */
  it("bounds the folder call and the upload with one deadline", async () => {
    await withVideoFile(async (videoPath) => {
      const seen: (AbortSignal | undefined)[] = [];
      await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        {
          destination: destinationFor({
            ensureFolder: async (_p, signal) => {
              seen.push(signal);
            },
            uploadLargeFile: async (_p, _l, _m, signal) => {
              seen.push(signal);
              return uploaded(1);
            },
          }),
          readJobsite: jobsite,
          record: async () => {},
          log: silentLog,
        },
      );

      expect(seen).toHaveLength(2);
      expect(seen[0]).toBe(seen[1]);
      // A timeout signal, not an inert one. `AbortSignal.timeout` produces a
      // signal with a `reason` of a TimeoutError once it fires; before it
      // fires the distinguishable property is that it is abortable at all.
      expect(seen[0]).toBeInstanceOf(AbortSignal);
      expect(seen[0]!.aborted).toBe(false);
    });
  });

  /**
   * THE DEADLINE FIRES. The test above proves both calls share ONE signal and
   * proves nothing about whether that signal can ever abort: a fresh
   * `new AbortController().signal` satisfies "is an AbortSignal" and "is not
   * aborted yet", which is what a mutation battery used to walk straight past.
   * Five minutes cannot be waited out, so the bound is driven at five
   * milliseconds and the production number is pinned separately below.
   */
  it("gives up when the deadline passes", async () => {
    await withVideoFile(async (videoPath) => {
      const outcome = await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        {
          deadlineMs: 5,
          destination: destinationFor({
            ensureFolder: async () => {},
            uploadLargeFile: async (_p, _l, _m, signal) => {
              // What a real uploader does: waits on the network, and is
              // abandoned when the caller's signal fires.
              await new Promise((resolve, reject) => {
                signal.addEventListener("abort", () =>
                  reject(signal.reason as Error),
                );
                setTimeout(resolve, 5_000);
              });
              return uploaded(1);
            },
          }),
          readJobsite: jobsite,
          record: async () => {},
          log: silentLog,
        },
      );
      expect(outcome).toBe("failed");
    });
  });

  it("holds the report queue for five minutes at the most", () => {
    // A PIN, and it is only worth anything beside the test above. That one
    // proves the mechanism is a real deadline; this one makes changing how long
    // the job queue can be held a deliberate edit rather than a quiet one. The
    // queue's concurrency is 1, so this number is time no other project
    // manager's report is being built.
    expect(ARCHIVE_DEADLINE_MS).toBe(300_000);
  });

  it("freezes the destination before it touches the network", async () => {
    await withVideoFile(async (videoPath) => {
      const order: string[] = [];
      await archiveWalkthrough(
        { jobId: 9, reportId: 7, videoPath, originalFilename: "clip.mp4" },
        {
          destination: destinationFor({
            ensureFolder: async (folderPath) => {
              order.push(`folder:${folderPath}`);
            },
            uploadLargeFile: async (dropboxPath) => {
              order.push(`upload:${dropboxPath}`);
              return uploaded(1);
            },
          }),
          readJobsite: jobsite,
          record: async (row) => {
            order.push(`record:${row.dropboxPath}`);
          },
          log: silentLog,
        },
      );

      // The folder is the file's own parent, and the recorded path is the one
      // that was uploaded to. Recomputing after the upload would let a folder
      // edit between the two record a destination the bytes never went to.
      expect(order).toEqual([
        "folder:/Site Visit Videos/willow-bend-4",
        "upload:/Site Visit Videos/willow-bend-4/willow-bend-report-7-walkthrough.mp4",
        "record:/Site Visit Videos/willow-bend-4/willow-bend-report-7-walkthrough.mp4",
      ]);
    });
  });
});

describe("the running signal", () => {
  // A POSITIVE CONTROL IN BOTH DIRECTIONS. `isWalkthroughArchiveRunning`
  // returning a constant `false` would make the runner behave exactly as it
  // does today and no outcome assertion anywhere would notice.
  it("answers false until a destination is set, and true after", () => {
    setWalkthroughArchiveDestination(null);
    expect(isWalkthroughArchiveRunning()).toBe(false);
    setWalkthroughArchiveDestination(destinationFor(uploaderSpy([])));
    expect(isWalkthroughArchiveRunning()).toBe(true);
    setWalkthroughArchiveDestination(null);
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });
});
