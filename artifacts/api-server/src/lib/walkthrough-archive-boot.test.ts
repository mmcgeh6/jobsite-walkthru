import { afterEach, describe, expect, it, vi } from "vitest";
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
