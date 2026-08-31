import { describe, expect, it, vi } from "vitest";
import path from "path";
import fs from "fs/promises";
import os from "os";
import {
  archiveWalkthrough,
  ARCHIVE_DEADLINE_MS,
  describeFolderCollision,
  isWalkthroughArchiveRunning,
  joinVideoPath,
  setWalkthroughArchiveDestination,
  walkthroughRelativePath,
  type WalkthroughArchiveDestination,
} from "./walkthrough-archive";
import { VIDEOS_DIR } from "./storage-paths";
import { MAX_WALKTHROUGH_BYTES } from "@workspace/video-upload";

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

describe("describeFolderCollision", () => {
  // FOUR DIRECTIONS, and each is a different mistake somebody makes typing two
  // free-text folders into a dashboard. A single "they differ" assertion passes
  // for three of them.
  it("refuses the identical folder", () => {
    expect(describeFolderCollision("/Reports", "/Reports")).toMatch(
      /same folder/,
    );
  });

  it("refuses a video folder nested inside the reports folder", () => {
    expect(describeFolderCollision("/Reports", "/Reports/Videos")).toMatch(
      /inside DROPBOX_ROOT_FOLDER/,
    );
  });

  it("refuses a reports folder nested inside the video folder", () => {
    expect(describeFolderCollision("/Media/Reports", "/Media")).toMatch(
      /inside DROPBOX_VIDEO_FOLDER/,
    );
  });

  it("allows two sibling folders", () => {
    expect(describeFolderCollision("/Reports", "/Videos")).toBeNull();
  });

  // The bug a bare `startsWith` ships. `/Reports` is not a parent of
  // `/ReportsArchive`, and refusing it would make a perfectly good pair of
  // folders unusable with a message blaming the wrong thing.
  it("does not mistake a shared name prefix for nesting", () => {
    expect(describeFolderCollision("/Reports", "/ReportsArchive")).toBeNull();
    expect(describeFolderCollision("/ReportsArchive", "/Reports")).toBeNull();
  });

  /**
   * TWO SPELLINGS OF THE SAME FOLDER. Dropbox normalises paths to NFC, so a
   * reports folder typed with a precomposed e-acute and a video folder typed
   * with a combining accent are ONE folder to Dropbox and two different strings
   * to a naive comparison. Without the normalisation the guard returns null,
   * the boot arms, and walkthroughs are filed where the general contractor
   * reads. A mutation battery deleted the `.normalize` call and nothing went
   * red until this existed.
   */
  it("sees through two Unicode spellings of one folder name", () => {
    const precomposed = "/R\u00e9ports"; // é as one code point
    const decomposed = "/Re\u0301ports"; // e + combining acute
    expect(precomposed).not.toBe(decomposed);
    expect(describeFolderCollision(precomposed, decomposed)).toMatch(
      /same folder/,
    );
    expect(
      describeFolderCollision(precomposed, `${decomposed}/Videos`),
    ).toMatch(/inside DROPBOX_ROOT_FOLDER/);
  });

  it("ignores leading and trailing slashes and case", () => {
    expect(describeFolderCollision("Reports/", "/reports")).toMatch(
      /same folder/,
    );
  });

  it("says nothing when either folder is empty, leaving that refusal to the boot", () => {
    expect(describeFolderCollision("", "/Videos")).toBeNull();
    expect(describeFolderCollision("/Reports", "")).toBeNull();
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
