import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import { VIDEOS_DIR } from "./storage-paths";
import { startWalkthroughArchive } from "./walkthrough-archive-boot";
import {
  isWalkthroughArchiveRunning,
  setWalkthroughArchiveDestination,
} from "./walkthrough-archive";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const credentials = {
  DROPBOX_APP_KEY: "key",
  DROPBOX_APP_SECRET: "secret",
  DROPBOX_REFRESH_TOKEN: "refresh",
};

const createClient = vi.fn(() => ({
  ensureFolder: vi.fn(),
  uploadLargeFile: vi.fn(),
})) as unknown as Parameters<typeof startWalkthroughArchive>[0]["createClient"];

afterEach(() => {
  setWalkthroughArchiveDestination(null);
  vi.clearAllMocks();
});

describe("startWalkthroughArchive", () => {
  it("is OFF with no video folder, which is the shipped state", () => {
    const result = startWalkthroughArchive({
      env: { ...credentials, DROPBOX_ROOT_FOLDER: "/Reports" },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    expect(result.reason).toMatch(/DROPBOX_VIDEO_FOLDER is not set/);
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });

  it("arms with credentials and a folder that does not collide", () => {
    const result = startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Reports",
        DROPBOX_VIDEO_FOLDER: "/Site Visit Videos",
      },
      log,
      createClient,
    });
    expect(result).toEqual({ started: true, reason: null });
    expect(isWalkthroughArchiveRunning()).toBe(true);
  });

  /**
   * WHAT IT ARMED, not merely that it armed something.
   *
   * No assertion above reads the destination, so `videoFolder: reportFolder`
   * passes every one of them: the boot would run its collision guard, agree the
   * two folders differ, and then arm the REPORTS folder as the video
   * destination anyway. That is the exact outcome the guard exists to prevent,
   * reached through the guard.
   */
  it("arms the video folder it was given, and the credentials behind it", async () => {
    const upload = {
      ensureFolder: vi.fn(async () => {}),
      uploadLargeFile: vi.fn(async () => 1),
    };
    const create = vi.fn(() => upload) as unknown as Parameters<
      typeof startWalkthroughArchive
    >[0]["createClient"];

    startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Reports",
        DROPBOX_VIDEO_FOLDER: "/Site Visit Videos",
      },
      log,
      createClient: create,
    });

    expect(create).toHaveBeenCalledWith({
      appKey: "key",
      appSecret: "secret",
      refreshToken: "refresh",
    });

    // A REAL FILE INSIDE THE VIDEO DIRECTORY, because the containment guard
    // runs BEFORE the destination is read. An earlier version of this test used
    // a path that guard refuses, so it never reached the folder at all and
    // asserted only that the singleton was consulted: `videoFolder:
    // reportFolder` passed it, arming the reports folder as the video
    // destination through the very guard written to prevent that.
    await fs.mkdir(VIDEOS_DIR, { recursive: true });
    const videoPath = path.join(VIDEOS_DIR, `boot-test-${process.pid}.mp4`);
    await fs.writeFile(videoPath, "not really a video");
    try {
      const { archiveWalkthrough } = await import("./walkthrough-archive");
      await archiveWalkthrough(
        { jobId: 1, reportId: 2, videoPath, originalFilename: "x.mp4" },
        {
          readJobsite: async () => ({
            projectId: 4,
            projectName: "Willow Bend",
          }),
          record: async () => {},
          log: { warn: vi.fn(), info: vi.fn() },
        },
      );

      // WHERE IT AIMED. This is the assertion the whole test exists for.
      expect(upload.uploadLargeFile).toHaveBeenCalledWith(
        "/Site Visit Videos/willow-bend-4/willow-bend-report-2-walkthrough.mp4",
        videoPath,
        expect.any(Number),
        expect.anything(),
      );
      expect(upload.ensureFolder).toHaveBeenCalledWith(
        "/Site Visit Videos/willow-bend-4",
        expect.anything(),
      );
    } finally {
      await fs.rm(videoPath, { force: true });
    }
  });

  it("refuses a folder that names the top level of the account", () => {
    for (const value of ["/", "///", " / "]) {
      const result = startWalkthroughArchive({
        env: {
          ...credentials,
          DROPBOX_ROOT_FOLDER: "/Reports",
          DROPBOX_VIDEO_FOLDER: value,
        },
        log,
        createClient,
      });
      // Truthy strings that strip to nothing. Armed, they would log "archiving
      // is on" and then throw out of `joinVideoPath` on every report for ever.
      expect(result.started).toBe(false);
      expect(isWalkthroughArchiveRunning()).toBe(false);
    }
  });

  it("refuses a folder that collides with the reports folder, and stays off", () => {
    const result = startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Reports",
        DROPBOX_VIDEO_FOLDER: "/Reports/Videos",
      },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    expect(result.reason).toMatch(/general contractor reads/);
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });

  it("refuses a folder with no credentials behind it, loudly", () => {
    const result = startWalkthroughArchive({
      env: {
        DROPBOX_ROOT_FOLDER: "/Reports",
        DROPBOX_VIDEO_FOLDER: "/Videos",
      },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    expect(isWalkthroughArchiveRunning()).toBe(false);
    // ERROR, not info. A folder set with no credentials is somebody
    // half-configuring the feature, which reads differently from nobody having
    // switched it on.
    expect(log.error).toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it("leaves the destination cleared after a refusal, never a stale one", () => {
    startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Reports",
        DROPBOX_VIDEO_FOLDER: "/Videos",
      },
      log,
      createClient,
    });
    expect(isWalkthroughArchiveRunning()).toBe(true);

    startWalkthroughArchive({
      env: { ...credentials, DROPBOX_ROOT_FOLDER: "/Reports" },
      log,
      createClient,
    });
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });

  it("treats a whitespace-only folder as unset rather than as a destination", () => {
    const result = startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Reports",
        DROPBOX_VIDEO_FOLDER: "   ",
      },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });
});
