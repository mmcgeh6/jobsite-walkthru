import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import { VIDEOS_DIR } from "./storage-paths";
import { startWalkthroughArchive } from "./walkthrough-archive-boot";
import {
  isWalkthroughArchiveRunning,
  setWalkthroughArchiveDestination,
  walkthroughArchiveDestination,
} from "./walkthrough-archive";
import { setWalkthroughPurger, walkthroughPurger } from "./walkthrough-purge";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const credentials = {
  DROPBOX_APP_KEY: "key",
  DROPBOX_APP_SECRET: "secret",
  DROPBOX_REFRESH_TOKEN: "refresh",
};

// The fake carries the PURGE methods too, because the boot registers the same
// object twice: once as the uploader, once as the deleter. A fake with only the
// upload half would let the registration assertions below pass against a boot
// that registered something the purge cannot use.
const createClient = vi.fn(() => ({
  ensureFolder: vi.fn(),
  uploadLargeFile: vi.fn(),
  currentPathRoot: vi.fn(),
  deleteFile: vi.fn(),
})) as unknown as Parameters<typeof startWalkthroughArchive>[0]["createClient"];

afterEach(() => {
  setWalkthroughArchiveDestination(null);
  setWalkthroughPurger(null);
  vi.clearAllMocks();
});

describe("startWalkthroughArchive", () => {
  it("is OFF with the switch unset, which is the shipped state", () => {
    const result = startWalkthroughArchive({
      env: { ...credentials, DROPBOX_ROOT_FOLDER: "/Site Visits" },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    expect(result.reason).toMatch(/WALKTHROUGH_ARCHIVE is not set/);
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });

  /**
   * THE SWITCH IS THE WHOLE GUARD NOW, so every near-miss gets a case.
   *
   * The variable this replaced named a folder, so an unconfigured deployment
   * was off AND had nowhere to write. The destination is now
   * `DROPBOX_ROOT_FOLDER`, which every deployment that delivers PDFs already
   * has, so this comparison is the entire distance between a merge and 500MB of
   * the client's footage moving into their account. Each of these is a value
   * somebody could plausibly type meaning yes.
   *
   * `createClient` is asserted UNCALLED rather than only checking the result,
   * because constructing a Dropbox client is the observable side effect: a boot
   * that built one and then declined to register it would pass a
   * `started: false` assertion while having minted a credentialled object.
   */
  it.each([
    ["the empty string", ""],
    ["the word false", "false"],
    ["a zero", "0"],
    ["a capitalised true", "True"],
    ["an upper-case true", "TRUE"],
    ["a true with a leading space", " true"],
    ["a true with a trailing space", "true "],
    ["a yes", "yes"],
    ["a one", "1"],
  ])("stays off for %s", (_why, value) => {
    const result = startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Site Visits",
        WALKTHROUGH_ARCHIVE: value,
      },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    expect(isWalkthroughArchiveRunning()).toBe(false);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("arms with the switch, a root folder and credentials", () => {
    const result = startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Site Visits",
        WALKTHROUGH_ARCHIVE: "true",
      },
      log,
      createClient,
    });
    expect(result).toEqual({ started: true, reason: null });
    expect(isWalkthroughArchiveRunning()).toBe(true);
  });

  /**
   * WHAT IT ARMED, not merely that it armed something, and after this card that
   * assertion carries the acceptance criterion for the whole change.
   *
   * The expected path is the jobsite folder the PDF sweeper writes into:
   * `dropboxRelativePdfPath` produces `willow-bend-4/willow-bend-report-2.pdf`
   * under the same root, so this test says the two land together. It is written
   * as a literal rather than built from the other generator on purpose, because
   * two generators derived from each other agree by construction and prove
   * nothing about where either one actually points.
   */
  it("aims at the same jobsite folder the report PDF is delivered to", async () => {
    const upload = {
      ensureFolder: vi.fn(async () => {}),
      uploadLargeFile: vi.fn(async () => ({
        sizeBytes: 1,
        id: "id:abc",
        rev: "0123456789ab",
        pathRoot: null,
      })),
    };
    const create = vi.fn(() => upload) as unknown as Parameters<
      typeof startWalkthroughArchive
    >[0]["createClient"];

    startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Site Visits",
        WALKTHROUGH_ARCHIVE: "true",
      },
      log,
      createClient: create,
    });

    expect(create).toHaveBeenCalledWith({
      appKey: "key",
      appSecret: "secret",
      refreshToken: "refresh",
    });

    // A REAL FILE INSIDE THE VIDEO DIRECTORY, because `containedIn` realpaths
    // the parent and runs BEFORE the destination is read. A fabricated path
    // answers `absent`, so the upload assertions below would never be reached
    // and this test would assert only that the singleton was consulted.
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

      // WHERE IT AIMED. This is the assertion the whole test exists for, and
      // the folder is the one the PDF for report 2 of project 4 goes to.
      expect(upload.uploadLargeFile).toHaveBeenCalledWith(
        "/Site Visits/willow-bend-4/willow-bend-report-2-walkthrough.mp4",
        videoPath,
        expect.any(Number),
        expect.anything(),
      );
      expect(upload.ensureFolder).toHaveBeenCalledWith(
        "/Site Visits/willow-bend-4",
        expect.anything(),
      );
    } finally {
      await fs.rm(videoPath, { force: true });
    }
  });

  // `it.each`, not a loop inside one `it`. The log mock is module-level and
  // cleared in `afterEach`, so a loop shares one mock across three cases and the
  // first failure hides the other two.
  it.each(["/", "///", " / "])(
    "refuses the root folder %o, which names the top level of the account",
    (value) => {
      const result = startWalkthroughArchive({
        env: {
          ...credentials,
          WALKTHROUGH_ARCHIVE: "true",
          DROPBOX_ROOT_FOLDER: value,
        },
        log,
        createClient,
      });
      // Truthy strings that strip to nothing. Armed, they would log "archiving
      // is on" and then throw out of `joinVideoPath` on every report for ever.
      expect(result.started).toBe(false);
      // THE REASON, not just the verdict. Every fixture in this file now has a
      // second and dominant way to be off, because the switch defaults to off,
      // so a test asserting only `started === false` would go on passing after
      // this refusal was deleted outright.
      expect(result.reason).toMatch(/DROPBOX_ROOT_FOLDER names the top level/);
      expect(isWalkthroughArchiveRunning()).toBe(false);
    },
  );

  it("refuses a switch with no root folder behind it, loudly", () => {
    const result = startWalkthroughArchive({
      env: { ...credentials, WALKTHROUGH_ARCHIVE: "true" },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    expect(result.reason).toMatch(/DROPBOX_ROOT_FOLDER is not set/);
    expect(isWalkthroughArchiveRunning()).toBe(false);
    expect(log.error).toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it("refuses a switch with no credentials behind it, loudly", () => {
    const result = startWalkthroughArchive({
      env: {
        DROPBOX_ROOT_FOLDER: "/Site Visits",
        WALKTHROUGH_ARCHIVE: "true",
      },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    expect(isWalkthroughArchiveRunning()).toBe(false);
    // ERROR, not info. A switch on with nothing behind it is somebody
    // half-configuring the feature, which reads differently from nobody having
    // switched it on.
    expect(log.error).toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  /**
   * THE ORDER OF THE REFUSALS, asserted rather than assumed.
   *
   * With the switch off and the root also unusable, the answer must name the
   * switch and must be INFO. Reading the folder first would report an ordinary
   * switched-off deployment as broken configuration, and somebody would go and
   * "fix" a folder that was never the problem.
   */
  it("blames the switch, not the folder, when both are unset", () => {
    const result = startWalkthroughArchive({
      env: { ...credentials },
      log,
      createClient,
    });
    expect(result.reason).toMatch(/WALKTHROUGH_ARCHIVE is not set/);
    expect(log.info).toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("leaves the destination cleared after a refusal, never a stale one", () => {
    startWalkthroughArchive({
      env: {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Site Visits",
        WALKTHROUGH_ARCHIVE: "true",
      },
      log,
      createClient,
    });
    expect(isWalkthroughArchiveRunning()).toBe(true);

    startWalkthroughArchive({
      env: { ...credentials, DROPBOX_ROOT_FOLDER: "/Site Visits" },
      log,
      createClient,
    });
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });

  it("treats a whitespace-only root folder as unset rather than as a destination", () => {
    const result = startWalkthroughArchive({
      env: {
        ...credentials,
        WALKTHROUGH_ARCHIVE: "true",
        DROPBOX_ROOT_FOLDER: "   ",
      },
      log,
      createClient,
    });
    expect(result.started).toBe(false);
    // Named, so this cannot pass because the switch happened to be off.
    expect(result.reason).toMatch(/DROPBOX_ROOT_FOLDER is not set/);
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });
});

/**
 * THE PURGE'S REGISTRATION, asserted through the real boot.
 *
 * `walkthrough-purge.test.ts` exercises the setter and the getter directly,
 * which proves the pair works and proves nothing about whether anything calls
 * the setter. Deleting `setWalkthroughPurger(client)` from this boot left that
 * test green while every production pass returned an idle result: retention
 * silently switched off, with no failing test and no log line saying so.
 *
 * Both directions, because only the pair is meaningful. Arming must register;
 * every refusal must clear, or a deployment that armed once and was then
 * misconfigured would keep deleting through a client nothing had re-validated.
 */
describe("registering the client the purge deletes through", () => {
  const armed = {
    ...credentials,
    DROPBOX_ROOT_FOLDER: "/Site Visits",
    WALKTHROUGH_ARCHIVE: "true",
  };

  it("registers the SAME object it armed the archiver with", () => {
    startWalkthroughArchive({ env: armed, log, createClient });
    const purger = walkthroughPurger();
    expect(purger).not.toBeNull();
    // One client, so one access-token cache and one path-root cache. Two would
    // race the delivery sweeper for the same account rate limit.
    expect(purger).toBe(walkthroughArchiveDestination()?.upload);
  });

  it.each([
    [
      "the switch unset",
      { ...credentials, DROPBOX_ROOT_FOLDER: "/Site Visits" },
    ],
    [
      "the switch set to something other than true",
      {
        ...credentials,
        DROPBOX_ROOT_FOLDER: "/Site Visits",
        WALKTHROUGH_ARCHIVE: "false",
      },
    ],
    [
      "a root folder that is only slashes",
      {
        ...credentials,
        WALKTHROUGH_ARCHIVE: "true",
        DROPBOX_ROOT_FOLDER: "///",
      },
    ],
    [
      "no credentials",
      { WALKTHROUGH_ARCHIVE: "true", DROPBOX_ROOT_FOLDER: "/Site Visits" },
    ],
  ])("clears the registration on %s", (_why, env) => {
    // Arm first, so the refusal has something to clear. Without this the
    // assertion passes against a boot that never registers anything at all.
    startWalkthroughArchive({ env: armed, log, createClient });
    expect(walkthroughPurger()).not.toBeNull();

    startWalkthroughArchive({ env, log, createClient });
    expect(walkthroughPurger()).toBeNull();
    expect(isWalkthroughArchiveRunning()).toBe(false);
  });
});
