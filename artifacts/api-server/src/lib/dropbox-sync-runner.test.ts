import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  runDropboxSyncTick,
  startDropboxSyncPoller,
  activeDropboxFolderLink,
  dropboxRelativePdfPath,
  joinDropboxPath,
  transientBackoffMs,
  DropboxSyncError,
  SYNC_CANDIDATE_WINDOW,
  SYNC_LEASE_SECONDS,
  SYNC_MAX_ATTEMPTS_PER_TICK,
  endsTheTick,
  SYNC_TICK_MS,
  BACKOFF_BASE_MS,
  BACKOFF_CEILING_MS,
  RENDER_RACE_RETRY_MS,
  RECOVERY_UNPARK_LIMIT,
  MAX_UNRECORDED_FAILURES,
  MAX_STORED_ERROR_CHARS,
  sanitiseStoredError,
  resetQuarantineForTests,
  type DropboxSyncDeps,
  type SyncTickResult,
} from "./dropbox-sync-runner";
import { RENDER_YIELDED } from "./ensure-fresh-pdf";
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";
import {
  SYNC_QUIET_PERIOD_MS,
  SYNC_CEILING_MS,
} from "./dropbox-sync-eligibility";
import { retryAfterFromDbNow } from "./dropbox-sync-sql";
import { logger } from "./logger";
import type {
  DropboxSyncStore,
  QueueHealthReading,
  SyncCandidate,
} from "./dropbox-sync-store";

/**
 * The runner is where every rule that can be wrong lives, and this file is the
 * only thing that executes any of them.
 *
 * `vitest.config.ts` points `DATABASE_URL` at `test_unused`, so nothing here can
 * touch Postgres. The store is a fake of the interface rather than a mock of the
 * module, which is the same choice the frontend suite makes for `fetch`: a
 * mocked module turns states into props you set, while a fake of the seam still
 * has to be reached by real control flow.
 *
 * ASSERT THE ARGUMENTS, NOT JUST THE CALL. An earlier version of this file
 * checked that `claim` happened and not what it was given, that `ensureFreshPdf`
 * ran and not for which report, and that a path was recorded and not which path.
 * A review found seven mutants that survived it, the worst being "render report
 * 1 and upload it under report 2's name": every test stayed green while the
 * general contractor received another jobsite's document. `expect.any(Number)`
 * is how a test looks thorough and proves nothing.
 *
 * What this file CANNOT prove, stated so nobody reads more into a green run than
 * is there: the SQL in `dropbox-sync-store.ts`. The marking statement, the epoch
 * filter and the claim's exclusion are executed only by
 * `scripts/dropbox-sync-sql-gate.mjs`, which is part of this card for exactly
 * that reason.
 */

const BASE = 1_000_000_000_000;
const t = (ms: number) => new Date(ms);
const ROOT = "/TME - Houston Sales Folder/_Site Visits";
// Deliberately NOT the unix epoch. With `new Date(0)` here, an implementation
// that ignores the configured value and hardcodes `new Date(0)` produces the
// identical call and the assertion proves nothing. Mutation testing found it.
const EPOCH = new Date("2026-07-01T00:00:00.000Z");

// The logger is spied on in places. Restoring per test rather than at the end
// of a test body: a failing assertion would otherwise skip the restore and
// leave every later test running against a stubbed logger.
afterEach(() => {
  vi.restoreAllMocks();
  // The quarantine is MODULE state, so it outlives a test. Without this, a test
  // that quarantines report 7 silently changes the meaning of every later test
  // that uses the default candidate, which is also report 7: they would stop
  // exercising what their names say and start asserting the quarantine.
  resetQuarantineForTests();
});

function makeCandidate(over: Partial<SyncCandidate> = {}): SyncCandidate {
  return {
    reportId: 7,
    reportRevision: 3,
    reportUpdatedAt: t(BASE),
    behindSince: t(BASE),
    dropboxPath: null,
    projectId: 4,
    projectName: "Willow Bend",
    permanentFailures: 0,
    transientFailures: 0,
    // NEVER DELIVERED, deliberately, and it has to stay that way. These three
    // are what the runner compares the post-render read against to decide there
    // is nothing worth sending, so a default that matched the disk would put
    // every test in this file down that branch and none of them would exercise
    // an upload any more. Null is also the honest pairing with `dropboxPath:
    // null` above: this is a report the sweeper has never pushed.
    syncedRevision: null,
    syncedLayoutVersion: null,
    syncedProjectName: null,
    // TRUE by default, and the direction is the point. This field gates the
    // settle branch, so a `false` default would put every fixture in this file
    // down the unvouched path at once: the tests asserting an upload would keep
    // passing for the wrong reason, and the only red one would be the control
    // proving the runner still settles, which then reads as the test to fix.
    // True means a test that cares about the unvouched path has to say so.
    deliveryDescriptionVouched: true,
    ...over,
  };
}

/**
 * The renderer the fixture's file on disk was drawn by.
 *
 * A literal rather than `PDF_LAYOUT_VERSION`. The constant is a digest of the
 * renderer's source, so it moves whenever anything in that graph is edited, and
 * a fixture keyed on it would make these assertions depend on a value no test
 * here has any opinion about. What the runner compares is one string against
 * another; which strings they are is the product's business, not this file's.
 */
const STORED_LAYOUT = "renderer-that-drew-the-file";

/**
 * The jobsite name PRINTED on the fixture's file on disk.
 *
 * Equal to the candidate's `projectName` by default, and that is load bearing
 * rather than tidy: the runner refuses to upload when the two differ, so a
 * default that disagreed would send every test in this file down the
 * rename-race branch instead of the upload it means to exercise. A test that
 * wants the race asks for it, by passing a different `pdfProjectName`.
 */
const STORED_PROJECT_NAME = "Willow Bend";

interface Harness {
  deps: DropboxSyncDeps;
  store: { [K in keyof DropboxSyncStore]: ReturnType<typeof vi.fn> };
  uploader: {
    ensureFolder: ReturnType<typeof vi.fn>;
    uploadPdf: ReturnType<typeof vi.fn>;
  };
  ensureFreshPdf: ReturnType<typeof vi.fn>;
  order: string[];
}

function makeHarness(
  options: {
    candidates?: SyncCandidate[];
    now?: Date;
    pdfRevision?: number | null;
    pdfLayoutVersion?: string | null;
    pdfProjectName?: string | null;
    /** `null` for "no such report", distinct from a row with null columns. */
    storedPdfRender?: null;
    claimed?: boolean;
    /**
     * The renderer standing aside for a person, PER REPORT.
     *
     * A function so a test can flip it mid-tick, and it takes the report id
     * because the outcome is report-specific: the point of the change this
     * pins is that a report needing no redraw is delivered while another one
     * stands aside in the same tick.
     */
    standAside?: (reportId: number) => boolean;
    localPath?: string | null;
    sizeBytes?: number;
    uploadPdf?: ReturnType<typeof vi.fn>;
    ensureFolder?: ReturnType<typeof vi.fn>;
    config?: Partial<DropboxSyncDeps["config"]>;
    /** What the watchdog's read answers. Omitted means a healthy empty queue. */
    queueHealth?: QueueHealthReading;
  } = {},
): Harness {
  const order: string[] = [];
  const track = <T>(name: string, value: T) =>
    vi.fn(async () => {
      order.push(name);
      return value;
    });

  const store = {
    markReportsBehind: track("markReportsBehind", 0),
    // A VALID, HEALTHY READING BY DEFAULT, never a bare `vi.fn()`.
    //
    // The watchdog runs from the timer callback on every poller test in this
    // file, so a fake returning `undefined` would reach the decision function
    // in all of them. It would throw, the watchdog's own catch would swallow
    // it, and every one of those tests would stay green over a monitor that
    // never worked. That is the recorded shape where adding one export to a
    // module mocked by seventeen files turned exactly one of them into an
    // unexplained failure while the other sixteen sat on the same landmine.
    //
    // Empty rather than merely well-formed: `headReportId: null` is the
    // ordinary production state, and it is also what keeps the stall-detector
    // test's `error.mock.calls.length` assertion measuring only the stall.
    readQueueHealth: vi.fn(async () => {
      order.push("readQueueHealth");
      return (
        options.queueHealth ?? {
          headReportId: null,
          headBehindSince: null,
          headSyncedAt: null,
          oldestReportId: null,
          oldestSyncedAt: null,
          behindCount: 0,
          serviceableCount: 0,
          undeliverableCount: 0,
          now: options.now ?? t(BASE + SYNC_QUIET_PERIOD_MS + 1),
        }
      );
    }),
    listCandidates: vi.fn(async () => {
      order.push("listCandidates");
      return {
        candidates: options.candidates ?? [makeCandidate()],
        now: options.now ?? t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    }),
    claim: track("claim", options.claimed ?? true),
    readStoredPdfRender: track(
      "readStoredPdfRender",
      options.storedPdfRender === null
        ? null
        : {
            pdfRevision:
              options.pdfRevision === undefined ? 3 : options.pdfRevision,
            pdfLayoutVersion:
              options.pdfLayoutVersion === undefined
                ? STORED_LAYOUT
                : options.pdfLayoutVersion,
            pdfProjectName:
              options.pdfProjectName === undefined
                ? STORED_PROJECT_NAME
                : options.pdfProjectName,
          },
    ),
    recordDropboxPath: track("recordDropboxPath", undefined),
    // TRUE, because true is what the real store answers when the row it meant
    // to update is still there. A fake resolving `undefined` would make every
    // delivery in this file take the abandoned-copy branch, which is the
    // opposite of the ordinary path these tests describe.
    recordSuccess: track("recordSuccess", true),
    recordAbandonedDelivery: track("recordAbandonedDelivery", undefined),
    recordNothingToSend: track("recordNothingToSend", undefined),
    recordRendererDecline: track("recordRendererDecline", undefined),
    recordActiveRenderer: track("recordActiveRenderer", undefined),
    recordPermanentFailure: track("recordPermanentFailure", undefined),
    deadLetter: track("deadLetter", undefined),
    recordTransientFailure: track("recordTransientFailure", undefined),
    release: track("release", undefined),
    clearDeepTransientBackoff: track("clearDeepTransientBackoff", 0),
    // NO `as unknown as` ANYWHERE IN THIS HARNESS, and there were TWO of them.
    // Removing one and leaving its twin at the `deps` assignment below is what
    // the first attempt did, while this comment claimed the cast was gone.
    // Cross-model review found the survivor.
    //
    // The intersection is doing two different jobs and both are load-bearing:
    //
    //  - `Record<keyof DropboxSyncStore, ...>` is KEY COMPLETENESS. A method
    //    added to the interface fails this file at compile time. With the cast
    //    it did not: adding `clearDeepTransientBackoff` to the interface left
    //    every test in here green while the call site hit `undefined`, threw,
    //    and was swallowed by the catch in `unparkOthers`. A dead feature with
    //    a green suite, measured rather than imagined.
    //  - `& DropboxSyncStore` is SIGNATURES. Key completeness alone accepts a
    //    fake whose method takes the wrong arguments or returns the wrong type,
    //    which is the harness lying about the seam it exists to model.
    //
    // `satisfies` rather than a type annotation, because the concrete `Mock`
    // types have to survive for `h.store.claim.mock.calls` to be readable.
  } satisfies Record<keyof DropboxSyncStore, ReturnType<typeof vi.fn>> &
    DropboxSyncStore;

  const uploader = {
    ensureFolder:
      options.ensureFolder ??
      vi.fn(async () => {
        order.push("ensureFolder");
      }),
    uploadPdf:
      options.uploadPdf ??
      vi.fn(async () => {
        order.push("uploadPdf");
      }),
  };

  // THE YIELD LIVES IN THIS PORT NOW, not in a separate predicate the runner
  // consults. `standAside` models the renderer answering RENDER_YIELDED, which
  // it does only when this report needed a redraw AND a person's render was in
  // flight. A fixture that says nothing gets today's ordinary behaviour.
  //
  // Modelling it as one port rather than two is what keeps this harness honest:
  // a fake that exposed "is a render in flight" separately from "did the render
  // happen" could express a state the product cannot reach, which is a report
  // that stands aside while its file is already fresh. That state was the bug.
  const standAside = options.standAside ?? (() => false);

  const ensureFreshPdf = vi.fn(async (reportId: number) => {
    order.push("ensureFreshPdf");
    if (standAside(reportId)) return RENDER_YIELDED;
    return options.localPath === undefined
      ? "/var/data/pdfs/report-7.pdf"
      : options.localPath;
  });

  const deps: DropboxSyncDeps = {
    store,
    uploader,
    ensureFreshPdf,
    pdfSizeBytes: async () => options.sizeBytes ?? 40_000,
    config: {
      rootFolder: ROOT,
      syncEpoch: EPOCH,
      ...options.config,
    },
  };

  return { deps, store, uploader, ensureFreshPdf, order };
}

describe("dropboxRelativePdfPath", () => {
  it("puts the jobsite in the folder AND in the filename", () => {
    // The filename matters as much as the folder. On disk nobody opens
    // /var/data, so a path of serial numbers costs nothing. In Dropbox the path
    // IS the artefact and a general contractor reads it.
    expect(dropboxRelativePdfPath(7, 4, "Willow Bend")).toBe(
      "willow-bend-4/willow-bend-report-7.pdf",
    );
  });

  it("is RELATIVE, carrying no root folder", () => {
    // Frozen into dropbox_path, so anything in it can never be changed again.
    // The root is a config value that spike 86bb8k2c4 is expected to change, and
    // freezing it would split the population across two roots for ever.
    const relative = dropboxRelativePdfPath(7, 4, "Willow Bend");

    expect(relative.startsWith("/")).toBe(false);
    expect(relative).not.toContain("_Site Visits");
  });

  /**
   * The finding that mattered most in this review, because it is a product
   * failure rather than a bug.
   *
   * `projects.name` has no unique constraint and the generate flow creates a
   * project from a PM's free text, so two rows can share a name and NOT be the
   * same jobsite. Keying the folder on the slug alone put two jobsites'
   * deliverables in one folder that a general contractor reads. Nothing
   * overwrote anything, because the report id is in the filename, which is
   * precisely what made it silent.
   */
  it("never puts two different jobsites in one folder, even with identical names", () => {
    const first = dropboxRelativePdfPath(1, 4, "Willow Bend");
    const second = dropboxRelativePdfPath(2, 9, "Willow Bend");

    expect(first.split("/")[0]).not.toBe(second.split("/")[0]);
  });

  it("still collapses three spellings of the SAME jobsite into one folder", () => {
    // Same project row, so this is one jobsite by definition rather than by
    // guessing from a string.
    const folders = ["Willow Bend", "willow bend", "Willow-Bend"].map(
      (name) => dropboxRelativePdfPath(1, 4, name).split("/")[0],
    );

    expect(new Set(folders).size).toBe(1);
  });

  it("falls back to ids when nothing survives slugification", () => {
    // slugifyProjectName returns "" here, and its own doc comment says callers
    // must handle that. Interpolating it would produce an empty path segment.
    const path = dropboxRelativePdfPath(7, 4, "現場");

    expect(path).toBe("project-4/report-7.pdf");
    expect(path).not.toContain("//");
  });

  it("gives two reports for one jobsite two filenames in one folder", () => {
    const first = dropboxRelativePdfPath(1, 4, "Willow Bend");
    const second = dropboxRelativePdfPath(2, 4, "Willow Bend");

    expect(first).not.toBe(second);
    expect(first.split("/")[0]).toBe(second.split("/")[0]);
  });

  it("bounds a pasted name so the path cannot be born invalid", () => {
    // Dropbox caps a component at 255 characters and nothing upstream bounds
    // the name: new_project_name has no maxLength in the spec. An over-long
    // path would be frozen into dropbox_path and stay broken even after
    // somebody shortened the name, because nothing recomputes.
    const path = dropboxRelativePdfPath(7, 4, "A".repeat(600));

    for (const segment of path.split("/")) {
      expect(segment.length).toBeLessThan(255);
    }
  });
});

describe("joinDropboxPath", () => {
  it("normalises a root folder however it was typed into the dashboard", () => {
    const expected = "/_Site Visits/willow-bend-4/willow-bend-report-1.pdf";
    const relative = dropboxRelativePdfPath(1, 4, "Willow Bend");

    for (const root of ["_Site Visits", "/_Site Visits", "/_Site Visits/"]) {
      expect(joinDropboxPath(root, relative)).toBe(expected);
    }
  });

  /**
   * The empty string is the dangerous value, not a merely invalid one. It would
   * yield a root of "/", so the sweeper would create jobsite folders at the TOP
   * LEVEL of the client's Dropbox, which their whole organisation can see. The
   * value is typed into the Render dashboard by hand because render.yaml never
   * syncs, so a missing variable is the expected failure, not an exotic one.
   */
  it("refuses a root that normalises to nothing", () => {
    for (const root of ["", "/", "///"]) {
      expect(() => joinDropboxPath(root, "a/b.pdf")).toThrow(/top level/);
    }
  });
});

describe("transientBackoffMs", () => {
  it("waits longer than the tick even on the first failure", () => {
    // Against the CONSTANT, not the literal 30_000 it happens to equal today.
    // Raising SYNC_TICK_MS is a plausible tuning change, and against a literal
    // this test would stay green while the relation its name states was broken:
    // a backoff below the tick expires before the next pass and is a no-op.
    expect(transientBackoffMs(0)).toBeGreaterThan(SYNC_TICK_MS);
  });

  it("doubles", () => {
    expect(transientBackoffMs(1)).toBe(transientBackoffMs(0) * 2);
    expect(transientBackoffMs(2)).toBe(transientBackoffMs(0) * 4);
  });

  it("stops at a ceiling instead of growing without bound", () => {
    expect(transientBackoffMs(50)).toBe(transientBackoffMs(500));
    expect(transientBackoffMs(500)).toBeLessThanOrEqual(BACKOFF_CEILING_MS);
    expect(Number.isFinite(transientBackoffMs(1000))).toBe(true);
  });
});

describe("runDropboxSyncTick", () => {
  it("still reads the queue while somebody is rendering, rather than giving up the tick", async () => {
    // THE INVERSION OF AN EARLIER TEST, and worth stating as one. This used to
    // assert `order` was empty and the tick reported `render-busy`, because a
    // blanket check returned before any query whenever a render was in flight.
    // That check stood aside for a render the sweeper was usually not going to
    // perform: the report it delivers normally has a fresh file already. So the
    // queue is read now, and standing aside is decided per report, at the render.
    const h = makeHarness({ candidates: [], standAside: () => true });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "idle" });
    expect(h.order).toEqual(["markReportsBehind", "listCandidates"]);
  });

  /**
   * The decision is taken inside the renderer, at the moment it would take a
   * slot, and reaches this file as one value on the port. Nothing here samples
   * "is a render in flight": a predicate on this side could only be the
   * negation of the freshness check, which is true for several states that
   * render nothing, and it would be read a round trip before the render it
   * predicts.
   */
  it("stands aside at the render, giving the lease straight back", async () => {
    let downloading = false;
    const now = t(BASE + SYNC_QUIET_PERIOD_MS + 1);
    const h = makeHarness({ now, standAside: () => downloading });
    // Flipped on the CLAIM, so the tick's own reads all happen first: a fixture
    // that is true from the start cannot tell "decided at the render" from
    // "decided before the queue was read", which is the distinction this test
    // is named after.
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      downloading = true;
      return true;
    });

    const info = vi.spyOn(logger, "info").mockImplementation(() => logger);
    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "render-busy", reportId: 7 });
    expect(h.ensureFreshPdf).toHaveBeenCalledWith(7);
    // THE LOG IS AN ASSERTION, not decoration. A delivery that stands aside and
    // one that was never eligible leave the same trace in the world otherwise:
    // no upload, no counter, a lease released. Before this change the sweeper
    // gave up silently, which is exactly why the card could not say how often
    // it happened, and this project has no staging to watch instead.
    const stoodAside = info.mock.calls.filter((call) =>
      String(call[1]).includes("stood aside"),
    );
    expect(stoodAside).toHaveLength(1);
    expect(stoodAside[0]![0]).toEqual({ reportId: 7 });
    info.mockRestore();
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    // The lease goes straight back, or the report waits five minutes to be
    // reconsidered for something that was nobody's fault. The EXACT delay, not
    // "a number": too short and the row is instantly re-claimable, so a busy
    // process would claim and release the same report on every tick.
    //
    // A DURATION, and that is the fix rather than a detail of it. An instant
    // computed from the pass's clock reading was already in the past by the
    // time this write landed, because the render it is reacting to had run in
    // between.
    expect(h.store.release).toHaveBeenCalledWith(7, RENDER_RACE_RETRY_MS);
  });

  it("anchors behind_since before it reads candidates, not after", async () => {
    // Both assertions, and the first is not decoration. indexOf returns -1 for
    // a step that never ran, and -1 is less than every real index, so the
    // ordering assertion alone passes for an implementation that deleted the
    // marking statement entirely. Caught by mutation testing.
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    expect(h.order).toContain("markReportsBehind");
    expect(h.order.indexOf("markReportsBehind")).toBeLessThan(
      h.order.indexOf("listCandidates"),
    );
  });

  it("passes the configured epoch and window to the store, not something else", async () => {
    // A mutant substituting `new Date(0)` for the epoch is green without this,
    // and it removes the deploy-day protection: the entire pre-launch backlog
    // gets anchored and drained at one report per tick, ahead of the report the
    // client is actually watching.
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    expect(h.store.markReportsBehind).toHaveBeenCalledWith(
      h.deps.config.syncEpoch,
    );
    expect(h.store.listCandidates).toHaveBeenCalledWith(
      h.deps.config.syncEpoch,
      SYNC_CANDIDATE_WINDOW,
    );
  });

  it("claims for the configured lease, not for zero", async () => {
    // `expect.any(Number)` passed for a zero-second lease, which sets
    // retry_after to now() and deletes the exclusion the claim exists for.
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    expect(h.store.claim).toHaveBeenCalledWith(7, 4, SYNC_LEASE_SECONDS);
  });

  it("honours a lease override from config", async () => {
    const h = makeHarness({ config: { leaseSeconds: 42 } });

    await runDropboxSyncTick(h.deps);

    expect(h.store.claim).toHaveBeenCalledWith(7, 4, 42);
  });

  it("reports idle with nothing behind", async () => {
    const h = makeHarness({ candidates: [] });

    expect(await runDropboxSyncTick(h.deps)).toEqual({ kind: "idle" });
    expect(h.store.claim).not.toHaveBeenCalled();
  });

  /**
   * The starvation bug an earlier design had, and the reason the store selects
   * a window instead of claiming the single oldest row. A report somebody is
   * still editing stays the oldest-behind for as long as they keep working.
   */
  it("takes the first ELIGIBLE candidate, and does all its work for THAT report", async () => {
    // Both offsets are relative to the quiet period rather than absolute, so
    // this reads as "one settled, one mid-edit" whatever that window is set
    // to. Written as literal seconds it silently became "both mid-edit" the
    // first time the window was lengthened.
    const now = t(BASE + SYNC_QUIET_PERIOD_MS + 1);
    const stillBeingEdited = makeCandidate({
      reportId: 1,
      behindSince: t(BASE), // oldest, so it sorts first
      reportUpdatedAt: t(BASE + SYNC_QUIET_PERIOD_MS - 9_999), // edited 10 seconds ago
    });
    const settled = makeCandidate({
      reportId: 2,
      behindSince: t(BASE + 1_000),
      reportUpdatedAt: t(BASE), // untouched for the whole quiet period
    });
    const h = makeHarness({ candidates: [stillBeingEdited, settled], now });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 2, syncedRevision: 3 });
    expect(h.store.claim).toHaveBeenCalledTimes(1);
    expect(h.store.claim).toHaveBeenCalledWith(2, 4, SYNC_LEASE_SECONDS);
    // The claim naming report 2 does not prove the RENDER did. Without these,
    // a runner that claims 2 and then renders and uploads report 1 is green,
    // and the general contractor gets another jobsite's document filed under
    // this one, permanently, with recordSuccess marking it delivered.
    expect(h.ensureFreshPdf).toHaveBeenCalledWith(2);
    expect(h.store.readStoredPdfRender).toHaveBeenCalledWith(2);
    expect(h.store.recordSuccess).toHaveBeenCalledWith(
      2,
      3,
      STORED_LAYOUT,
      STORED_PROJECT_NAME,
      // REPORT 2's path, and the fifth argument is now part of what this test
      // proves rather than noise: it fences the update, so a runner that
      // claimed 2 and uploaded 1's path would stamp nothing and record an
      // orphan instead of marking the wrong report delivered.
      "willow-bend-4/willow-bend-report-2.pdf",
    );
  });

  it("syncs one report per tick even when several are eligible", async () => {
    // The header of the module states this as a rule. MAX_CONCURRENT_RENDERS is
    // 2 and global, so a tick that queued 25 renders would put every PM's
    // download behind them on the same event loop.
    const now = t(BASE + SYNC_QUIET_PERIOD_MS + 1);
    const h = makeHarness({
      candidates: [
        makeCandidate({ reportId: 1, reportUpdatedAt: t(BASE) }),
        makeCandidate({ reportId: 2, reportUpdatedAt: t(BASE) }),
        makeCandidate({ reportId: 3, reportUpdatedAt: t(BASE) }),
      ],
      now,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 1, syncedRevision: 3 });
    expect(h.store.claim).toHaveBeenCalledTimes(1);
    expect(h.ensureFreshPdf).toHaveBeenCalledTimes(1);
    expect(h.uploader.uploadPdf).toHaveBeenCalledTimes(1);
  });

  it("claims nothing at all when every candidate is mid-edit", async () => {
    const now = t(BASE + 60_000);
    const warn = vi.spyOn(logger, "warn");
    const h = makeHarness({
      candidates: [
        makeCandidate({ reportId: 1, reportUpdatedAt: t(BASE + 59_000) }),
        makeCandidate({ reportId: 2, reportUpdatedAt: t(BASE + 58_000) }),
      ],
      now,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "deferred", candidates: 2 });
    expect(h.store.claim).not.toHaveBeenCalled();
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    // The negative half. Without it the window guard can be deleted and the
    // warning fires on every tick where anyone is editing anything, which is
    // routine, so the one signal that means "a settled report is not being
    // seen" becomes noise and stops being actionable.
    expect(warn).not.toHaveBeenCalled();
  });

  it("says out loud when the candidate window is full and nothing is eligible", async () => {
    const now = t(BASE + 60_000);
    const candidates = Array.from({ length: SYNC_CANDIDATE_WINDOW }, (_, i) =>
      makeCandidate({ reportId: i + 1, reportUpdatedAt: t(BASE + 59_000) }),
    );
    const h = makeHarness({ candidates, now });
    const warn = vi.spyOn(logger, "warn");

    await runDropboxSyncTick(h.deps);

    expect(warn).toHaveBeenCalledWith(
      { window: SYNC_CANDIDATE_WINDOW, quarantined: 0 },
      expect.stringContaining("window"),
    );
  });

  it("raises the quarantine alarm ONCE, not on every tick, when every candidate is quarantined", async () => {
    // The two look identical from the outside (nothing gets delivered) and need
    // different actions, so they must not share a log line. Found by
    // cross-model review: filtering quarantine AFTER the query means a
    // quarantined report still occupies a slot in the window, which is the same
    // starvation shape SYNC_CANDIDATE_WINDOW exists to prevent.
    const candidates = Array.from({ length: 2 }, (_, i) =>
      makeCandidate({ reportId: i + 1 }),
    );
    const h = makeHarness({
      candidates,
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503", "transient");
      }),
    });
    h.store.recordTransientFailure.mockRejectedValue(new Error("0x00"));
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);

    // Two reports, three unrecordable failures each, so both quarantine. Then
    // five more ticks with nothing left it is willing to touch.
    for (let i = 0; i < MAX_UNRECORDED_FAILURES * 2 + 5; i++) {
      await runDropboxSyncTick(h.deps);
    }
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("deferred");

    const allQuarantined = error.mock.calls.filter((call) =>
      String(call[1]).includes("every report currently behind has been"),
    );
    // ONE, across a dozen ticks. The sweeper runs every thirty seconds and this
    // state does not clear on its own, so a per-tick line would be about 2,880
    // a day. The same argument was already applied to the un-park line, and
    // leaving this louder one exempt was the inconsistency review found.
    expect(allQuarantined).toHaveLength(1);
    expect(allQuarantined[0]?.[0]).toMatchObject({
      quarantined: 2,
      candidates: 2,
    });
  });

  it("an idle sweeper reaches the idle return without logging anything", async () => {
    // Honest about WHAT this covers. The first version of this test claimed to
    // prove a `candidates.length > 0` guard on the quarantine alarm; mutation
    // showed the guard was dead code, because an empty window returns `idle`
    // before the alarm is reached, and the test was passing on that early
    // return. The guard is gone. What is left worth asserting is the early
    // return itself, which is what actually keeps a quiet sweeper quiet.
    const h = makeHarness({ candidates: [] });
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);

    expect((await runDropboxSyncTick(h.deps)).kind).toBe("idle");
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    // And it stopped before doing any work, which is the reason it is quiet.
    expect(h.store.claim).not.toHaveBeenCalled();
  });

  it("does no work when another worker already holds the lease", async () => {
    const h = makeHarness({ claimed: false });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "raced", reportId: 7 });
    expect(h.ensureFreshPdf).not.toHaveBeenCalled();
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
  });

  it("renders, uploads to the joined path, and records the revision on disk", async () => {
    const h = makeHarness();

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(h.uploader.uploadPdf).toHaveBeenCalledWith(
      `${ROOT}/willow-bend-4/willow-bend-report-7.pdf`,
      "/var/data/pdfs/report-7.pdf",
      expect.any(AbortSignal),
    );
    expect(h.store.recordSuccess).toHaveBeenCalledWith(
      7,
      3,
      STORED_LAYOUT,
      STORED_PROJECT_NAME,
      "willow-bend-4/willow-bend-report-7.pdf",
    );
    // Success is recorded only after the bytes are gone. Reversed, a report
    // whose upload throws is written as synced, so `synced_revision <>
    // revision` excludes it from every future tick: it never retries, never
    // dead-letters, and the only signal is the client saying it never arrived.
    expect(h.order.indexOf("uploadPdf")).toBeLessThan(
      h.order.indexOf("recordSuccess"),
    );
  });

  it("records an abandoned copy when its delivery row vanished mid-upload", async () => {
    // THE ORPHAN THIS WHOLE RECORD EXISTS FOR, and it needs no re-filing race
    // to construct in a test: `recordSuccess` answering false IS the condition,
    // and in production it is answered false by the re-filing route having
    // deleted the row while this upload was still running.
    //
    // Reachable because the lease does not bound the work it covers. Only the
    // upload leg carries a deadline; the render ahead of it waits on an
    // unbounded queue, so render plus upload can exceed the five minute lease.
    // The route then sees no live lease and `synced_at` still null (this
    // function is its only writer and it has not run yet), so it re-files a
    // report it believes was never delivered.
    //
    // The bytes are already in the OLD jobsite's folder at that point, and the
    // next tick uploads a second copy under the new jobsite. Without this
    // branch the first file is untracked for ever and the log line says the
    // push succeeded.
    const h = makeHarness();
    h.store.recordSuccess.mockResolvedValueOnce(false);
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const info = vi.spyOn(logger, "info").mockImplementation(() => logger);

    await runDropboxSyncTick(h.deps);

    // The RELATIVE path, the same form `dropbox_path` is frozen in, because
    // that is what the read compares against the live delivery path. Recording
    // the joined absolute path would make every row look distinct from the live
    // one and the panel would name the current file for ever.
    expect(h.store.recordAbandonedDelivery).toHaveBeenCalledWith(
      7,
      "willow-bend-4/willow-bend-report-7.pdf",
      expect.any(Date),
    );
    expect(
      error.mock.calls.some(([, msg]) =>
        String(msg).includes("a jobsite folder the report has left"),
      ),
    ).toBe(true);
    // AND NOT the success line. Logging both would leave the operator reading
    // "pushed a report PDF to Dropbox" for a delivery that landed nowhere
    // useful, which is exactly the sentence that hid this for as long as it
    // existed.
    expect(
      info.mock.calls.some(([, msg]) =>
        String(msg).includes("pushed a report PDF to Dropbox"),
      ),
    ).toBe(false);
  });

  it("still reports an orphaned delivery as the send it was", async () => {
    // RETITLED, because the earlier version of this test claimed to pin the
    // POSITION of `noteRowAcceptedAWrite` and did not. Review found it: the
    // counter is read only by `recordFailure`, so moving the call inside the
    // `else` produces this same result and the named mutant survived. A test
    // whose comment names a mutant it cannot kill is worse than no test, so
    // the position is pinned below by the only instrument that can see it, and
    // this one now asserts what it actually proves.
    //
    // What it proves is worth having: an orphaned upload is a bookkeeping
    // problem, not a failed send. Reporting it as a failure would retry the
    // upload and put a SECOND stray copy in the same folder.
    const h = makeHarness();
    h.store.recordSuccess.mockResolvedValueOnce(false);
    vi.spyOn(logger, "error").mockImplementation(() => logger);

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
  });

  it("clears the un-recorded-failure counter on BOTH paths, by position", async () => {
    // A SOURCE RULE, because no behavioural test in this harness can see it.
    // `unrecordedFailures` is read only on the failure path, so a delivery that
    // orphaned its row and one that did not are indistinguishable through every
    // observable this file has.
    //
    // The position is the claim. The counter bounds a loop where the DATABASE
    // refuses writes; a zero-row update is not that, since the statement
    // committed and simply had no target. Moving the call under the `else`
    // would hold the previous life's count against a report whose replacement
    // row has not been created yet, spending its three attempts before it
    // exists.
    const source = readFileSync(
      new URL("./dropbox-sync-runner.ts", import.meta.url),
      "utf8",
    );
    const clear = source.indexOf("noteRowAcceptedAWrite(reportId);");
    const branch = source.indexOf("if (!recorded) {");
    expect(clear, "the counter clear is gone").toBeGreaterThan(-1);
    expect(branch, "the orphan branch is gone").toBeGreaterThan(-1);
    // BEFORE the branch, so it runs whatever the branch decides.
    expect(clear).toBeLessThan(branch);
  });

  it("fences the success on the path it uploaded, not just the report id", async () => {
    // THE STALE-WORKER RACE, and it is the reason `recordSuccess` takes a path
    // at all. Sequence: this worker's lease expires mid-render; the re-filing
    // route deletes the delivery row; `markReportsBehind` recreates a pristine
    // one within thirty seconds; this worker's upload finally lands.
    //
    // Matching on `report_id` alone finds that replacement row and stamps it
    // delivered, so the NEW jobsite's row claims to hold a file that went to
    // the OLD jobsite's folder. Where the two jobsites share a name, which this
    // product supports, the revision, renderer and name axes then all agree and
    // nothing ever marks it behind again: the new folder never receives the
    // report.
    //
    // Asserted through the ARGUMENT rather than by simulating the race, because
    // the store is a fake here. The fence's SQL is executed against a real
    // engine in the manual PGlite gate, section 19.
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    const call = h.store.recordSuccess.mock.calls.at(-1);
    // The RELATIVE path, the form the column is frozen in. Passing the joined
    // absolute path would match zero rows on every ordinary delivery, so every
    // successful upload would be recorded as an orphan.
    expect(call?.[4]).toBe("willow-bend-4/willow-bend-report-7.pdf");
    expect(call?.[4]).not.toContain(ROOT);
  });

  it("still logs success, and records nothing abandoned, on the ordinary path", async () => {
    // THE POSITIVE CONTROL for the test above. Without it, a `recordSuccess`
    // that always answered false, or an abandoned branch that ran
    // unconditionally, would satisfy every assertion up there while breaking
    // every delivery in the product.
    const h = makeHarness();
    const info = vi.spyOn(logger, "info").mockImplementation(() => logger);

    await runDropboxSyncTick(h.deps);

    expect(h.store.recordAbandonedDelivery).not.toHaveBeenCalled();
    expect(
      info.mock.calls.some(([, msg]) =>
        String(msg).includes("pushed a report PDF to Dropbox"),
      ),
    ).toBe(true);
  });

  it("reports the delivery as done even if recording the orphan throws", async () => {
    // Bookkeeping about a delivery that HAPPENED. A throw here must not turn it
    // into a delivery reported as failed, which would retry the upload and put
    // a SECOND stray copy in the same folder. Same rule `unparkOthers` states
    // for itself two lines below, and the delete route is where this repo
    // learned it.
    const h = makeHarness();
    h.store.recordSuccess.mockResolvedValueOnce(false);
    h.store.recordAbandonedDelivery.mockRejectedValueOnce(
      new Error("insert failed"),
    );
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(
      error.mock.calls.some(([, msg]) =>
        String(msg).includes("could not record an abandoned Dropbox delivery"),
      ),
    ).toBe(true);
  });

  it("creates the FOLDER, not a folder named after the file", async () => {
    // `dropboxPath.slice(0, lastIndexOf("/"))` was asserted nowhere. Passing
    // the whole path creates a folder called willow-bend-report-7.pdf, and the
    // upload to that same path then conflicts for ever.
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    expect(h.uploader.ensureFolder).toHaveBeenCalledWith(
      `${ROOT}/willow-bend-4`,
      expect.any(AbortSignal),
    );
  });

  it("records the path when it computes it, before the folder exists", async () => {
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    expect(h.order.indexOf("recordDropboxPath")).toBeLessThan(
      h.order.indexOf("ensureFolder"),
    );
    // And it must be the SAME path, not merely a path. Recording one value and
    // uploading to another splits the report across two files, which is the
    // exact failure freezing the path exists to prevent.
    const recorded = h.store.recordDropboxPath.mock.calls[0][1] as string;
    const uploaded = h.uploader.uploadPdf.mock.calls[0][0] as string;
    expect(uploaded).toBe(joinDropboxPath(ROOT, recorded));
  });

  /**
   * The worst finding of the second review round. `walkthrough_date` is part of
   * the filename AND is PATCHable, so recomputing on every sync means a PM
   * correcting the date writes a SECOND PDF and leaves the first.
   */
  it("reuses a frozen path and never computes a second one", async () => {
    const frozen = "willow-bnd-4/willow-bnd-report-7.pdf";
    const h = makeHarness({
      candidates: [makeCandidate({ dropboxPath: frozen })],
    });

    await runDropboxSyncTick(h.deps);

    expect(h.uploader.uploadPdf).toHaveBeenCalledWith(
      `${ROOT}/${frozen}`,
      expect.any(String),
      expect.any(AbortSignal),
    );
    expect(h.store.recordDropboxPath).not.toHaveBeenCalled();
  });

  it("relocates a frozen path when the root folder changes", async () => {
    // The point of storing it relative. The spike is expected to change this
    // value, and freezing it would leave already-synced reports in the old root
    // for ever while new ones went to the new one.
    const frozen = "willow-bend-4/willow-bend-report-7.pdf";
    const h = makeHarness({
      candidates: [makeCandidate({ dropboxPath: frozen })],
      config: { rootFolder: "/Somewhere Else" },
    });

    await runDropboxSyncTick(h.deps);

    expect(h.uploader.uploadPdf).toHaveBeenCalledWith(
      `/Somewhere Else/${frozen}`,
      expect.any(String),
      expect.any(AbortSignal),
    );
  });

  it("refuses to upload a PDF older than the report, and charges nobody for it", async () => {
    const now = t(BASE + SYNC_QUIET_PERIOD_MS + 1);
    const h = makeHarness({
      candidates: [makeCandidate({ reportRevision: 5 })],
      pdfRevision: 4,
      now,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "render-race", reportId: 7 });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    // A popular report is not a failing one.
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    expect(h.store.recordTransientFailure).not.toHaveBeenCalled();
    // The exact delay, as a duration. Negative or already elapsed and the row
    // is instantly re-claimable, so a popular report burns a render slot every
    // 30 seconds for ever; too long and one lost race hides it for a month.
    expect(h.store.release).toHaveBeenCalledWith(7, RENDER_RACE_RETRY_MS);
  });

  it("uploads happily when the file on disk is NEWER than the report it picked up", async () => {
    const h = makeHarness({
      candidates: [makeCandidate({ reportRevision: 3 })],
      pdfRevision: 4,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 4 });
    expect(h.store.recordSuccess).toHaveBeenCalledWith(
      7,
      4,
      STORED_LAYOUT,
      STORED_PROJECT_NAME,
      "willow-bend-4/willow-bend-report-7.pdf",
    );
  });

  it("stamps a decline when the delivered file was drawn by another build", async () => {
    // THE CONVERGENCE CASE for the proactive renderer clause. This report was
    // selected because its stored PDF was drawn by an older build; the sweeper
    // picked it up and asked for a rebuild. The rebuild was declined, which
    // deliberately stamps nothing, so the file on disk is byte for byte the
    // one the general contractor already has.
    //
    // Without the stamp the same report is re-marked by the fourth clause,
    // claimed, rendered and walked back to this same branch on every thirty
    // second tick, for ever, burning a render each time. The stamp settles it
    // for this renderer version; the next version re-offers it exactly once.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: STORED_LAYOUT,
          syncedProjectName: STORED_PROJECT_NAME,
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: STORED_LAYOUT,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "nothing-newer", reportId: 7 });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    // The stamp carries the RUNNING build's constant, which is what the
    // predicate compares against the active row. STORED_LAYOUT here would
    // compare the delivered digest against itself and never settle.
    expect(h.store.recordRendererDecline).toHaveBeenCalledWith(
      7,
      PDF_LAYOUT_VERSION,
    );
    expect(h.store.recordNothingToSend).not.toHaveBeenCalled();
    // Not a failure. Nothing went wrong, so scoring it would burn the permanent
    // cap on a report behaving exactly as designed.
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    expect(h.store.recordTransientFailure).not.toHaveBeenCalled();
  });

  it("sends nothing when the file on disk is the file already delivered", async () => {
    // The PLAIN settle, distinguished from the decline above by who drew the
    // file: this build did, so nothing was offered and refused, and the stamp
    // must NOT be written. A stamp here would be cleared by the next delivery
    // anyway, but writing it records a decline that never happened.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: PDF_LAYOUT_VERSION,
          syncedProjectName: STORED_PROJECT_NAME,
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "nothing-newer", reportId: 7 });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    // Released, and nothing durable recorded. The predicate is already false
    // for this row, because the two sides being equal is what brought us here.
    expect(h.store.recordNothingToSend).toHaveBeenCalledWith(7);
    expect(h.store.recordRendererDecline).not.toHaveBeenCalled();
    // Not a failure. Nothing went wrong, so scoring it would burn the permanent
    // cap on a report behaving exactly as designed.
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    expect(h.store.recordTransientFailure).not.toHaveBeenCalled();
  });

  it("uploads rather than settling when nothing can vouch for the description", async () => {
    // THE CARD. A build that predates one of the described columns delivers,
    // moves `synced_at` and leaves the description holding the PREVIOUS
    // delivery's answer, so the row says the client holds a file drawn by a
    // renderer and named a jobsite that are no longer the ones in their folder.
    //
    // Every axis below MATCHES, deliberately, and that is the whole point: this
    // is the shape of all four rows in production, so on the deploy that adds
    // the columns every one of them arrives here with the values equal. Without
    // the vouched term this settles through `recordNothingToSend`, which writes
    // no stamp, so the marking statement re-marks the row on the next pass and
    // the sweeper burns a full render every thirty seconds, for ever.
    //
    // The descriptions are PRESENT, not null. An earlier version of this test
    // nulled them, which tested an implicit design that was rejected: the
    // candidate carries the raw values and a separate flag, so a fixture with
    // null descriptions would pass for a runner that never reads the flag.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: PDF_LAYOUT_VERSION,
          syncedProjectName: STORED_PROJECT_NAME,
          deliveryDescriptionVouched: false,
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toMatchObject({ kind: "synced", reportId: 7 });
    expect(h.uploader.uploadPdf).toHaveBeenCalled();
    expect(h.store.recordSuccess).toHaveBeenCalled();
    // Both settle writers, because either one leaves the row unvouched and
    // therefore behind on the next pass.
    expect(h.store.recordNothingToSend).not.toHaveBeenCalled();
    expect(h.store.recordRendererDecline).not.toHaveBeenCalled();
  });

  it("uploads an unvouched report drawn by another build, as fixture diversity", async () => {
    // WHAT THIS DOES AND DOES NOT PROVE, stated because an earlier name claimed
    // more. It does NOT exercise the `recordRendererDecline` branch: the vouched
    // term is first in the conjunction, so it short-circuits before `declined`
    // is ever computed, and no mutation of the shipped source kills this test
    // while sparing the one above it. The guard it was written to protect
    // against, applying the term to only one of the two settle writers, is a
    // restructure rather than a mutation, and the source-shape scan next door
    // is what catches that.
    //
    // It stays as fixture diversity: an unvouched report whose bytes were drawn
    // by something other than this build still uploads, and still records the
    // renderer that actually drew the file rather than the running constant.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: "an-older-renderer",
          syncedProjectName: STORED_PROJECT_NAME,
          deliveryDescriptionVouched: false,
        }),
      ],
      pdfRevision: 3,
      // Drawn by something that is not this build, which is what makes the
      // settle above choose the decline writer rather than the plain one.
      pdfLayoutVersion: "an-older-renderer",
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toMatchObject({ kind: "synced", reportId: 7 });
    expect(h.uploader.uploadPdf).toHaveBeenCalled();
    expect(h.store.recordRendererDecline).not.toHaveBeenCalled();
    expect(h.store.recordNothingToSend).not.toHaveBeenCalled();
  });

  it("still settles a report whose description IS vouched, so the guard is not a no-op", async () => {
    // THE CONTROL. Without it the two tests above pass for a runner that has
    // stopped settling anything at all, which would rewrite the general
    // contractor's file on every tick for every report: a worse defect than
    // the one being fixed, reached by over-applying its fix.
    //
    // Identical to the first test except for the flag. That is what makes the
    // pair prove the TERM rather than the fixture.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: PDF_LAYOUT_VERSION,
          syncedProjectName: STORED_PROJECT_NAME,
          deliveryDescriptionVouched: true,
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "nothing-newer", reportId: 7 });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.recordNothingToSend).toHaveBeenCalledWith(7);
  });

  it("still uploads when only the RENDERER moved and the revision stands still", async () => {
    // The gap this change exists for, from the runner's side. A download that
    // rebuilds a report after a renderer change moves `pdf_layout_version` and
    // leaves `revision` alone, so the content test can never see it and the
    // improved file sits on our disk while the row says the client is current.
    //
    // Half of the pair comparison. With the two conditions joined by OR instead
    // of AND, or with either side dropped, this report is read as already
    // delivered and the improved rendering never leaves the building.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: "the-renderer-they-were-sent",
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: STORED_LAYOUT,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(h.uploader.uploadPdf).toHaveBeenCalled();
    expect(h.store.recordNothingToSend).not.toHaveBeenCalled();
  });

  it("still uploads when only the CONTENT moved and the renderer stands still", async () => {
    // The other half of the same pair, and it has to be its own test. With one
    // fixture where both differ, a comparison that reads only one of the two
    // fields is indistinguishable from one that reads both.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportRevision: 4,
          syncedRevision: 3,
          syncedLayoutVersion: STORED_LAYOUT,
        }),
      ],
      pdfRevision: 4,
      pdfLayoutVersion: STORED_LAYOUT,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 4 });
    expect(h.uploader.uploadPdf).toHaveBeenCalled();
    expect(h.store.recordNothingToSend).not.toHaveBeenCalled();
  });

  it("still uploads when only the JOBSITE NAME moved and both others stand still", async () => {
    // The third axis, and it has to be its own test for the reason the two
    // above give. A rename moves neither the revision nor the renderer, so a
    // nothing-to-send test written over those two alone declares this report
    // already delivered and the corrected cover page never leaves the building.
    // That is not hypothetical: the eligibility clause selected this row, so
    // the only thing standing between a general contractor and a document
    // naming a jobsite that no longer exists is this comparison.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          projectName: "Willow Bend East",
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: STORED_LAYOUT,
          syncedProjectName: "Willow Bend",
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: STORED_LAYOUT,
      // The render picked the rename up, which is what the guard below requires
      // before anything is uploaded.
      pdfProjectName: "Willow Bend East",
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(h.uploader.uploadPdf).toHaveBeenCalled();
    expect(h.store.recordNothingToSend).not.toHaveBeenCalled();
  });

  it("refuses to upload a file still carrying the old jobsite name, and retries", async () => {
    // THE CONVERGENCE GUARD. The eligibility clause compares the delivered name
    // against the LIVE one while `recordSuccess` records what was DRAWN, so the
    // two meet only on a render that picked the rename up. `ensureFreshPdf` can
    // hand back a stale file when it exhausts its attempts, and uploading that
    // would both put the old name in the client's folder and record it as
    // delivered, leaving the row behind on the next tick: a full render and a
    // full overwrite of the contractor's file every thirty seconds, for ever.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          projectName: "Willow Bend East",
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: STORED_LAYOUT,
          syncedProjectName: "Willow Bend",
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: STORED_LAYOUT,
      pdfProjectName: "Willow Bend",
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "transient",
    });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    // NOT recorded as nothing to send: that path clears `behind_since`, and
    // this report genuinely is still behind.
    expect(h.store.recordNothingToSend).not.toHaveBeenCalled();
    // A COUNTED failure, not a flat release, and this is the assertion that
    // stops the loop coming back. Neither way into this branch heals on retry,
    // so a release that moves no counter is claimed and re-rendered on every
    // other tick for ever, keeps its `behind_since` anchor at the head of the
    // queue, and starves every other report with nothing above `info` in the
    // logs. The counter is what backs it off and makes it visible.
    expect(h.store.recordTransientFailure).toHaveBeenCalled();
    expect(h.store.release).not.toHaveBeenCalledWith(7, RENDER_RACE_RETRY_MS);
  });

  it("refuses a file that cannot say which jobsite name is printed on it", async () => {
    // Null is a render from before `pdf_project_name` existed, so the bytes on
    // disk genuinely cannot answer. Read as "matches" it would record the OLD
    // name as the new one and suppress the correction for ever, which is worse
    // than a retry: this branch is only reachable for a report the name clause
    // already selected.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          projectName: "Willow Bend East",
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: STORED_LAYOUT,
          syncedProjectName: "Willow Bend",
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: STORED_LAYOUT,
      pdfProjectName: null,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "transient",
    });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    // The one that cannot heal at all: `regenerate` reads a null name as
    // "cannot tell" and declines, so no retry ever stamps one. Counted rather
    // than released for exactly that reason.
    expect(h.store.recordTransientFailure).toHaveBeenCalled();
  });

  it("records the drawn jobsite name on the ordinary rename delivery", async () => {
    // The delivery this whole change exists for, end to end: a renamed jobsite,
    // a render that picked the rename up, an upload, and a row that now says
    // which name went out so the next tick leaves it alone.
    //
    // WHAT THIS CANNOT PROVE is which SOURCE that fourth argument came from.
    // The guard above refuses every path where the drawn name and the live name
    // differ, so by the time this call happens the two are equal by
    // construction and `candidate.projectName` produces an identical
    // assertion. Measured, not assumed: substituting it survived this test and
    // all 1638 api-server tests. That property is pinned by the source scan in
    // `dropbox-sync-runner-source-shape.test.ts` instead, which is the honest
    // instrument for it.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          projectName: "Willow Bend East",
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: STORED_LAYOUT,
          syncedProjectName: "Willow Bend",
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: STORED_LAYOUT,
      pdfProjectName: "Willow Bend East",
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(h.uploader.uploadPdf).toHaveBeenCalled();
    expect(h.store.recordSuccess).toHaveBeenCalledWith(
      7,
      3,
      STORED_LAYOUT,
      "Willow Bend East",
      "willow-bend-east-4/willow-bend-east-report-7.pdf",
    );
  });

  it("records the renderer that drew the file, read back rather than assumed", async () => {
    // The whole point of the column. A declined rebuild uploads the OLDER file,
    // so recording anything this process computed would tell the row the
    // general contractor holds a rendering nobody sent them, and the next
    // genuine difference would be read as already delivered.
    const h = makeHarness({
      candidates: [makeCandidate({ reportRevision: 3 })],
      pdfRevision: 3,
      pdfLayoutVersion: STORED_LAYOUT,
    });

    await runDropboxSyncTick(h.deps);

    expect(h.store.recordSuccess).toHaveBeenCalledWith(
      7,
      3,
      STORED_LAYOUT,
      STORED_PROJECT_NAME,
      "willow-bend-4/willow-bend-report-7.pdf",
    );
  });

  it("uploads rather than deciding two unknown renderers are the same file", async () => {
    // `null === null` is two unknowns, not one file. The delivered copy and the
    // copy on disk can be from different builds that both predate the column,
    // because a download can re-render between two uploads. Treating that as
    // "they already have it" is a client deliverable silently withheld, and the
    // only exit would be a content edit or a rename. An upload costs one
    // overwrite. Raised by the red team.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportRevision: 3,
          syncedRevision: 3,
          syncedLayoutVersion: null,
        }),
      ],
      pdfRevision: 3,
      pdfLayoutVersion: null,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(h.uploader.uploadPdf).toHaveBeenCalled();
    expect(h.store.recordNothingToSend).not.toHaveBeenCalled();
  });

  it("records a null renderer rather than inventing one for a file drawn before the column existed", async () => {
    // `pdf_layout_version` is null for anything rendered before that column
    // shipped. Null is "unknown", and writing the running build over it would
    // claim knowledge this process does not have about bytes it did not draw.
    const h = makeHarness({
      candidates: [makeCandidate({ reportRevision: 3 })],
      pdfRevision: 3,
      pdfLayoutVersion: null,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(h.store.recordSuccess).toHaveBeenCalledWith(
      7,
      3,
      null,
      STORED_PROJECT_NAME,
      "willow-bend-4/willow-bend-report-7.pdf",
    );
  });

  it("treats a report with no servable PDF as transient, not as broken", async () => {
    const h = makeHarness({ localPath: null });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "transient",
    });
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
  });

  it("treats a PDF on disk with no recorded revision as transient", async () => {
    // Without the explicit guard, `null < 3` coerces to `0 < 3` and the report
    // takes the render-race path for ever; with reportRevision 0 it goes the
    // other way and writes NULL into synced_revision, which leaves the report
    // permanently behind and re-uploaded on every tick.
    const h = makeHarness({ pdfRevision: null });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "transient",
    });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    expect(h.store.recordTransientFailure).toHaveBeenCalledWith(
      7,
      expect.stringContaining("revision"),
      transientBackoffMs(0),
    );
  });

  it("dead-letters an oversized PDF immediately instead of retrying it", async () => {
    const h = makeHarness({ sizeBytes: 500 * 1024 * 1024 });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "permanent",
    });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.deadLetter).toHaveBeenCalledWith(
      7,
      expect.stringContaining("ceiling"),
    );
    // The incrementing path would take five ticks and four more pdfkit renders
    // to reach the same answer.
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    // AND IT IS NOT RECORDED AS DELIVERED. Asserted separately from the
    // dead-letter because they are different writes and only this one is a lie
    // to the client: `recordSuccess` clears `behind_since` and stamps the
    // revision, so a refused report would read as delivered on the panel and in
    // the watchdog's population while nothing had reached the contractor.
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
  });

  it("refuses a maxPdfBytes that would disable the ceiling", async () => {
    // `config.maxPdfBytes ?? MAX_SYNC_PDF_BYTES` was the inline spelling, and
    // `??` is nullish-only: NaN passes through it and `bytes > NaN` is false for
    // every report, so the ceiling would be gone with nothing failing. Zero and
    // negatives fail the other way and refuse every report. Neither is a value
    // any caller means, so both throw rather than quietly becoming a constant.
    for (const bad of [NaN, Infinity, 0, -1]) {
      const h = makeHarness({ sizeBytes: 500 * 1024 * 1024 });
      h.deps.config.maxPdfBytes = bad;
      await expect(
        runDropboxSyncTick(h.deps),
        `maxPdfBytes ${bad} must be refused`,
      ).rejects.toThrow(RangeError);
      // BEFORE ANY REPORT IS TOUCHED, which the throw alone does not say. A
      // check moved below the claim still rejects, having already claimed a row
      // and taken its lease, and the placement is the whole reason the call sits
      // at the top of the tick rather than at the use site.
      expect(
        h.order,
        `maxPdfBytes ${bad} must stop the tick before it reads the queue`,
      ).toEqual([]);
    }
  });

  it("delivers a report exactly ON the ceiling", async () => {
    // The boundary, in the direction that costs a client deliverable. The guard
    // is `>`, so a report of exactly the ceiling must be delivered; `>=` would
    // dead-letter it permanently and nothing else here would notice.
    const h = makeHarness({ sizeBytes: 1024 });
    h.deps.config.maxPdfBytes = 1024;

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toMatchObject({ kind: "synced", reportId: 7 });
    expect(h.uploader.uploadPdf).toHaveBeenCalledTimes(1);
    expect(h.store.deadLetter).not.toHaveBeenCalled();
  });

  it("still uses the counting path for a fault that might not recur", async () => {
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("malformed path", "permanent");
      }),
    });

    await runDropboxSyncTick(h.deps);

    expect(h.store.recordPermanentFailure).toHaveBeenCalledWith(
      7,
      "malformed path",
    );
    expect(h.store.deadLetter).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
  });

  it("never counts a Dropbox outage against the report", async () => {
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503 from Dropbox", "transient");
      }),
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "transient",
    });
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    expect(h.store.recordTransientFailure).toHaveBeenCalled();
  });

  it("treats an unrecognised throw as transient", async () => {
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result.kind).toBe("failed");
    expect(h.store.recordTransientFailure).toHaveBeenCalled();
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
  });

  it("backs off further for a report that has already been failing", async () => {
    const throwing = () =>
      vi.fn(async () => {
        throw new DropboxSyncError("503", "transient");
      });
    const fresh = makeHarness({
      candidates: [makeCandidate({ transientFailures: 0 })],
      uploadPdf: throwing(),
    });
    const struggling = makeHarness({
      candidates: [makeCandidate({ transientFailures: 3 })],
      uploadPdf: throwing(),
    });

    await runDropboxSyncTick(fresh.deps);
    await runDropboxSyncTick(struggling.deps);

    const freshWait = fresh.store.recordTransientFailure.mock
      .calls[0][2] as number;
    const strugglingWait = struggling.store.recordTransientFailure.mock
      .calls[0][2] as number;

    expect(strugglingWait).toBeGreaterThan(freshWait);
  });

  it("honours a rate limit's own Retry-After over the curve", async () => {
    const now = t(BASE + SYNC_QUIET_PERIOD_MS + 1);
    const h = makeHarness({
      now,
      // A high prior count, so the curve would ask for far longer than the 429
      // does. Without that the assertion passes for an implementation that
      // ignores retryAfterMs entirely.
      candidates: [makeCandidate({ transientFailures: 10 })],
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("429", "transient", 8 * 60_000);
      }),
    });

    await runDropboxSyncTick(h.deps);

    const wait = h.store.recordTransientFailure.mock.calls[0][2] as number;
    expect(wait).toBe(8 * 60_000);
    // The curve at ten prior failures is the ceiling, so the header really did
    // win, and it won DOWNWARDS, which is the direction that has to be proven.
    expect(transientBackoffMs(10)).toBeGreaterThan(8 * 60_000);
  });

  /**
   * The header may LENGTHEN a wait and never shorten one below the curve's
   * first step, and that asymmetry is the second half of this card.
   *
   * `classifyDropboxFailure` accepts `Retry-After: 0`; its own comment calls
   * that "the exact loop Dropbox's guide warns about" while guarding only the
   * absent header. A zero wait writes `retry_after = now()`, which the claim's
   * exclusion admits on the very next tick, and because a header present at all
   * bypasses the curve, `transient_failures` gates nothing on that path. A
   * sustained 429 storm would then hit the client's own rate-limited Dropbox
   * account twice a minute for as long as it lasted. Found independently by two
   * reviewers.
   */
  it("never lets a rate limit shorten the wait below the first backoff step", async () => {
    for (const header of [0, 1, 5_000, BACKOFF_BASE_MS - 1]) {
      const h = makeHarness({
        uploadPdf: vi.fn(async () => {
          throw new DropboxSyncError("429", "transient", header);
        }),
      });

      await runDropboxSyncTick(h.deps);

      const wait = h.store.recordTransientFailure.mock.calls[0][2] as number;
      expect(wait).toBe(BACKOFF_BASE_MS);
      // The floor is only worth anything if it clears the tick. At or below it,
      // the row is claimable again on the very next pass.
      expect(wait).toBeGreaterThan(SYNC_TICK_MS);
    }
  });

  /**
   * A negative header now costs more than it used to, which is why it gets a
   * test it never had. Before this card it produced an instant slightly in the
   * past, so an early retry. Now an unclamped negative would reach the store,
   * which refuses it, from inside the catch block in `syncOne`.
   */
  it("clamps a negative Retry-After instead of letting it reach the store", async () => {
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("429", "transient", -60_000);
      }),
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result.kind).toBe("failed");
    const wait = h.store.recordTransientFailure.mock.calls[0][2] as number;
    expect(wait).toBe(BACKOFF_BASE_MS);
    expect(() => retryAfterFromDbNow(wait)).not.toThrow();
  });

  /**
   * The store's guards are loud on purpose, and this bounds what loud costs.
   *
   * `failTransiently` IS the catch block for the rest of `syncOne`, so before
   * this card a throw from the store had nothing above it but the poller, which
   * treats a throw as the loop itself having broken: "the tick crashed" in the
   * log, the lease holding the row for its full five minutes, no counter moved
   * and no error recorded. That happened once already, when `new Date(NaN)`
   * reached drizzle.
   */
  it("settles the pass when the PERMANENT failure write throws too", async () => {
    // The twin. The first version of this guard covered only the transient
    // path, and a red team found the permanent one uncovered; mutation then
    // showed that removing the guard again left every test green, because this
    // test did not exist. Both paths are called from the same catch block in
    // syncOne, so both have the same nothing above them.
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("malformed path", "permanent");
      }),
    });
    h.store.recordPermanentFailure.mockImplementation(async () => {
      throw new Error("could not write last_error");
    });
    const errors = vi.spyOn(logger, "error").mockImplementation(() => logger);

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "permanent",
    });
    // AND the delivery fault is still reported, not replaced by the
    // bookkeeping one. An earlier version returned as soon as the write threw,
    // so Sentry carried "could not record a failure" and nothing about the
    // dead-lettered report, which is the alert a person actually acts on.
    const reasons = errors.mock.calls.map(([fields]) =>
      typeof fields === "object" && fields !== null && "reason" in fields
        ? (fields as { reason?: unknown }).reason
        : undefined,
    );
    expect(reasons).toContain("malformed path");
  });

  it("settles the pass when the failure write itself throws", async () => {
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503", "transient");
      }),
    });
    h.store.recordTransientFailure.mockImplementation(async () => {
      throw new TypeError("retryAfterMs must be a finite number");
    });
    const errors = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const warns = vi.spyOn(logger, "warn").mockImplementation(() => logger);

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "transient",
    });
    expect(errors).toHaveBeenCalled();
    // AND the delivery fault is still reported. An earlier version returned as
    // soon as the write threw, leaving only the bookkeeping error, which
    // carries the store's message and nothing about why the report could not
    // be delivered.
    const reasons = warns.mock.calls.map(([fields]) =>
      typeof fields === "object" && fields !== null && "reason" in fields
        ? (fields as { reason?: unknown }).reason
        : undefined,
    );
    expect(reasons).toContain("503");
  });

  /**
   * `retryAfterMs` is the only number in the mechanism that comes from outside
   * the process, and it was the only one with no bound while the curve beside it
   * had two.
   */
  it("clamps an absurd Retry-After to the ceiling instead of losing the report", async () => {
    const now = t(BASE + SYNC_QUIET_PERIOD_MS + 1);
    const oneYearMs = 365 * 24 * 60 * 60 * 1000;
    const h = makeHarness({
      now,
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("429", "transient", oneYearMs);
      }),
    });

    await runDropboxSyncTick(h.deps);

    const wait = h.store.recordTransientFailure.mock.calls[0][2] as number;
    expect(wait).toBe(BACKOFF_CEILING_MS);
  });

  it("falls back to the curve when Retry-After is not a number at all", async () => {
    // new Date(NaN) is an Invalid Date, drizzle throws on it, and this path runs
    // inside a catch block, so the throw escaped the whole tick. The poller
    // logged "the tick crashed" while the lease parked the row for five minutes.
    const now = t(BASE + SYNC_QUIET_PERIOD_MS + 1);
    const h = makeHarness({
      now,
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("429", "transient", Number.NaN);
      }),
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result.kind).toBe("failed");
    const wait = h.store.recordTransientFailure.mock.calls[0][2] as number;
    expect(Number.isNaN(wait)).toBe(false);
    expect(wait).toBe(transientBackoffMs(0));
  });

  /**
   * THE CARD'S HEADLINE GUARANTEE, and the only assertion shape that holds it.
   *
   * The defect was not a wrong number, it was the wrong ANCHOR: the wait was
   * added to the clock reading taken at the top of the pass, and the write
   * happens after an upload that is allowed to run for two minutes, so the
   * first two steps of the curve landed in the past and the row was claimable
   * again 30 seconds later.
   *
   * Asserting a value cannot catch that, because the value was right. What
   * catches it is running the identical failure under two pass clocks a decade
   * apart and requiring the recorded argument to be the SAME. Anything derived
   * from the pass's reading differs by the offset between them; a duration does
   * not.
   */
  it("records a wait that does not move when the pass's clock moves", async () => {
    const failing = () =>
      vi.fn(async () => {
        throw new DropboxSyncError("503", "transient");
      });
    const early = makeHarness({
      now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      uploadPdf: failing(),
    });
    const decadeLater = makeHarness({
      now: t(BASE + SYNC_QUIET_PERIOD_MS + 1 + 10 * 365 * 24 * 3_600_000),
      uploadPdf: failing(),
    });

    await runDropboxSyncTick(early.deps);
    await runDropboxSyncTick(decadeLater.deps);

    const earlyWait = early.store.recordTransientFailure.mock.calls[0][2];
    const laterWait = decadeLater.store.recordTransientFailure.mock.calls[0][2];

    expect(earlyWait).toBe(laterWait);
    // And it is a DURATION rather than an instant that happens to match. An
    // epoch-milliseconds value is around 1e12, so this separates the two even
    // if some future refactor made both passes agree on a fixed clock.
    expect(earlyWait).toBe(transientBackoffMs(0));
    expect(earlyWait).toBeLessThan(24 * 3_600_000);
  });

  it("releases the render race on a delay that does not move with the pass's clock either", async () => {
    // The same defect, in the path that suffers most from it: this release
    // happens AFTER a render, so an instant computed before that render is the
    // most stale of all of them, and the consequence is a popular report
    // claimed and released on every single tick for ever.
    const stale = () => ({
      candidates: [makeCandidate({ reportRevision: 9 })],
      pdfRevision: 3,
    });
    const early = makeHarness({
      ...stale(),
      now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
    });
    const decadeLater = makeHarness({
      ...stale(),
      now: t(BASE + SYNC_QUIET_PERIOD_MS + 1 + 10 * 365 * 24 * 3_600_000),
    });

    await runDropboxSyncTick(early.deps);
    await runDropboxSyncTick(decadeLater.deps);

    expect(early.store.release.mock.calls[0][1]).toBe(
      decadeLater.store.release.mock.calls[0][1],
    );
    expect(early.store.release.mock.calls[0][1]).toBe(RENDER_RACE_RETRY_MS);
  });

  /**
   * A duration reaches the store or nothing does. The store turns it into
   * `now() + make_interval(...)` and refuses anything it cannot, so handing it
   * an instant would be refused by the store's sanity bound: an
   * epoch-milliseconds value is around 1.7e12, some fifty times above it. The
   * bound is what turns "parked in the year 58000" into a loud failure, which
   * is also why it is not removable as unreachable.
   */
  it("never hands the store anything but a plain number of milliseconds", async () => {
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503", "transient");
      }),
    });

    await runDropboxSyncTick(h.deps);

    const wait = h.store.recordTransientFailure.mock.calls[0][2];
    expect(typeof wait).toBe("number");
    expect(Number.isFinite(wait)).toBe(true);
    expect(wait).toBeGreaterThanOrEqual(0);
    expect(wait instanceof Date).toBe(false);
  });

  /**
   * Without a deadline, one Dropbox connection that trickles bytes does not
   * stall one report, it stalls the sweeper: the tick never settles, the
   * poller's guard never clears, and nothing throws or logs.
   */
  it("keeps a permanent refusal permanent when the deadline also fired", async () => {
    // THE DEADLINE ASKS THE WRONG QUESTION UNLESS IT DEFERS TO A CLASSIFIED
    // ERROR. Its branch tests whether the SIGNAL fired, not whether the signal
    // caused the failure, and the two come apart exactly as staged here: the
    // folder call spends the whole budget, so the timer has already fired by the
    // time the uploader raises an oversized-file refusal that has nothing to do
    // with it.
    //
    // Relabelling that report transient is not a cosmetic misfile. A transient
    // oversize never leaves the queue, so it becomes the oldest undelivered
    // report and latches the delivery-stopped alarm on for every report behind
    // it. Found as a surviving mutant: the guard was added without a test.
    const h = makeHarness({
      config: { uploadDeadlineMs: 5 },
      ensureFolder: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }),
      uploadPdf: vi.fn(async (_path: string, _local: string) => {
        throw new DropboxSyncError(
          "report-7.pdf is 999 bytes, above the 100 byte delivery ceiling",
          "permanent",
        );
      }),
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "permanent",
    });
    expect(h.store.recordPermanentFailure).toHaveBeenCalledWith(
      7,
      expect.stringContaining("delivery ceiling"),
    );
    // And NOT on the backoff curve, which is where the timer would have put it.
    expect(h.store.recordTransientFailure).not.toHaveBeenCalled();
  });

  it("aborts an upload that outlives its deadline, and calls it transient", async () => {
    const h = makeHarness({
      config: { uploadDeadlineMs: 20 },
      uploadPdf: vi.fn(
        (_path: string, _local: string, signal: AbortSignal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          }),
      ),
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({
      kind: "failed",
      reportId: 7,
      classification: "transient",
    });
    expect(h.store.recordTransientFailure).toHaveBeenCalledWith(
      7,
      expect.stringContaining("did not respond"),
      transientBackoffMs(0),
    );
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
  });

  it("gives the uploader a signal that is not already aborted", async () => {
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    const signal = h.uploader.uploadPdf.mock.calls[0][2] as AbortSignal;
    expect(signal.aborted).toBe(false);
  });

  it("measures the quiet period against the database clock, not the process clock", async () => {
    // Every timestamp in play was written by Postgres. Measuring them against
    // Date.now() folds container skew into the quiet period.
    const dbNow = t(BASE + 30_000);
    const h = makeHarness({
      now: dbNow,
      candidates: [makeCandidate({ reportUpdatedAt: t(BASE + 29_000) })],
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "deferred", candidates: 1 });
  });

  it("delivers a report that is edited continuously past the ceiling", async () => {
    const now = t(BASE + SYNC_CEILING_MS + 60_000);
    const h = makeHarness({
      now,
      candidates: [
        makeCandidate({
          behindSince: t(BASE),
          reportUpdatedAt: t(now.getTime() - 30_000),
        }),
      ],
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
  });

  it("logs which rule released the report", async () => {
    // decideSyncEligibility returns a reason and its doc justifies that by
    // calling it an operational signal. It was not one: the only production
    // caller read .eligible and dropped the reason, so the signal existed for
    // the tests alone. `ceiling-reached` in the logs means somebody is editing
    // faster than the report can be delivered.
    const info = vi.spyOn(logger, "info");
    const now = t(BASE + SYNC_CEILING_MS + 60_000);
    const h = makeHarness({
      now,
      candidates: [
        makeCandidate({
          behindSince: t(BASE),
          reportUpdatedAt: t(now.getTime() - 30_000),
        }),
      ],
    });

    await runDropboxSyncTick(h.deps);

    expect(info).toHaveBeenCalledWith(
      { reportId: 7, reason: "ceiling-reached" },
      expect.any(String),
    );
  });

  it("warns when it syncs a report the marking statement never anchored", async () => {
    const warn = vi.spyOn(logger, "warn");
    const h = makeHarness({
      candidates: [makeCandidate({ behindSince: null })],
    });

    await runDropboxSyncTick(h.deps);

    expect(warn).toHaveBeenCalledWith(
      { reportId: 7 },
      expect.stringContaining("anchor"),
    );
  });
});

describe("activeDropboxFolderLink", () => {
  /**
   * The accessor the folder-link ROUTE reads to decide whether it can answer at
   * all, and the reason it is tested here rather than only through the route:
   * the route mocks this module, so nothing over there exercises the lifecycle.
   * If a stopped poller left its entry behind, the route would go on creating
   * sharing objects in the client's Dropbox while the panel said delivery was
   * off, which is the disagreement this whole registry exists to prevent.
   */
  it("is null before a poller starts, present while it runs, and null again after stop", () => {
    expect(activeDropboxFolderLink()).toBeNull();

    const h = makeHarness();
    const linkerUploader = {
      ...h.deps.uploader,
      folderLink: async () => "https://www.dropbox.com/scl/fo/x",
    };
    const stop = startDropboxSyncPoller(
      { ...h.deps, uploader: linkerUploader },
      5_000,
    );
    try {
      const live = activeDropboxFolderLink();
      expect(live).not.toBeNull();
      // The root folder travels WITH the client, not separately. They are only
      // meaningful as a pair: the same relative path under a different root
      // names a different folder.
      expect(live!.rootFolder).toBe(ROOT);
      expect(live!.client).toBe(linkerUploader);
    } finally {
      stop();
    }

    // The same stop function that clears the config clears this.
    expect(activeDropboxFolderLink()).toBeNull();
  });

  it("registers nothing when the client cannot make a link", () => {
    const h = makeHarness();
    // The sweeper's own fake has no `folderLink`, which is every existing test
    // in this file. Registering `undefined` would make the route answer 502
    // where it should answer that delivery is off.
    const stop = startDropboxSyncPoller(h.deps, 5_000);
    try {
      expect(activeDropboxFolderLink()).toBeNull();
    } finally {
      stop();
    }
  });

  it("refuses to guess which account when two pollers are running", () => {
    const withLink = (url: string) => {
      const h = makeHarness();
      return {
        ...h.deps,
        uploader: { ...h.deps.uploader, folderLink: async () => url },
      };
    };
    const stopA = startDropboxSyncPoller(withLink("https://dbx/a"), 5_000);
    const stopB = startDropboxSyncPoller(withLink("https://dbx/b"), 5_000);
    try {
      // The OPPOSITE of activeDropboxSyncEpoch, which reports the widest cutoff,
      // and deliberately: being wrong about an epoch costs a PM one sentence,
      // while being wrong about which account to create a sharing object in
      // writes into the wrong client's storage.
      expect(activeDropboxFolderLink()).toBeNull();
    } finally {
      stopA();
      stopB();
    }
    expect(activeDropboxFolderLink()).toBeNull();
  });

  it("comes back after the second of two pollers stops", () => {
    const h = makeHarness();
    const uploader = {
      ...h.deps.uploader,
      folderLink: async () => "https://dbx/only",
    };
    const stopA = startDropboxSyncPoller({ ...h.deps, uploader }, 5_000);
    const stopB = startDropboxSyncPoller({ ...h.deps, uploader }, 5_000);
    try {
      expect(activeDropboxFolderLink()).toBeNull();
      stopB();
      // One left, so the answer is unambiguous again. An implementation that
      // gave up permanently, or that leaked B's entry, fails here.
      expect(activeDropboxFolderLink()).not.toBeNull();
    } finally {
      stopA();
      stopB();
    }
  });

  it("is idempotent about a stop called twice", () => {
    const h = makeHarness();
    const stop = startDropboxSyncPoller(
      {
        ...h.deps,
        uploader: {
          ...h.deps.uploader,
          folderLink: async () => "https://dbx/i",
        },
      },
      5_000,
    );
    stop();
    stop();
    expect(activeDropboxFolderLink()).toBeNull();
  });
});

describe("startDropboxSyncPoller", () => {
  it("never runs two ticks at once", async () => {
    // Real timers and a real slow tick. Fake timers freeze the promise the
    // guard is waiting on, so the test would time out rather than fail.
    let started = 0;
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    const h = makeHarness();
    h.store.markReportsBehind.mockImplementation(async () => {
      started += 1;
      await blocked;
      return 0;
    });

    const stop = startDropboxSyncPoller(h.deps, 5);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(started).toBe(1);

    release();
    stop();
  });

  it("says out loud when a tick has been stuck long enough to matter", async () => {
    // A tick that never SETTLES is not the same as one that rejects, and only
    // the second is visible. The first stops the sweeper for the whole
    // population while the process serves requests normally and nothing logs.
    const error = vi.spyOn(logger, "error");
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = makeHarness();
    h.store.markReportsBehind.mockImplementation(async () => {
      await blocked;
      return 0;
    });

    const stop = startDropboxSyncPoller(h.deps, 5);
    await new Promise((resolve) => setTimeout(resolve, 150));
    stop();
    release();

    expect(error).toHaveBeenCalledWith(
      { stalledForMs: expect.any(Number) },
      expect.stringContaining("has not finished"),
    );
    // Once per stall, not once per tick, or the log becomes the noise it exists
    // to stand out from.
    expect(error.mock.calls.length).toBe(1);
  });

  it("keeps ticking after a tick throws", async () => {
    let calls = 0;
    const h = makeHarness();
    h.store.markReportsBehind.mockImplementation(async () => {
      calls += 1;
      throw new Error("database went away");
    });

    const stop = startDropboxSyncPoller(h.deps, 5);
    await new Promise((resolve) => setTimeout(resolve, 60));
    stop();

    expect(calls).toBeGreaterThan(1);
  });

  it("does not hold the process open during a shutdown", async () => {
    // Render sends SIGTERM and waits. A ref'd interval keeps the event loop
    // alive and turns a deploy into a hang. The other poller tests all call
    // stop() explicitly, so they pass with or without the unref.
    const spy = vi.spyOn(globalThis, "setInterval");
    const h = makeHarness();

    const stop = startDropboxSyncPoller(h.deps, 5);
    const timer = spy.mock.results[0]?.value as NodeJS.Timeout;

    expect(timer.hasRef()).toBe(false);
    stop();
  });

  it("stops when told to", async () => {
    const h = makeHarness();

    const stop = startDropboxSyncPoller(h.deps, 5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    stop();
    const after = h.store.markReportsBehind.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(h.store.markReportsBehind.mock.calls.length).toBe(after);
  });
});

describe("sanitiseStoredError", () => {
  it("strips the NUL byte that Postgres refuses in a text value", () => {
    const withNul = `429 from Dropbox${String.fromCharCode(0)}retry`;
    expect(withNul).toContain(String.fromCharCode(0));
    expect(sanitiseStoredError(withNul)).toBe("429 from Dropboxretry");
  });

  it("strips the other C0 controls and DEL, but keeps tab and newline", () => {
    // Tab and newline survive because a stack trace or a multi-line Dropbox
    // error body is still readable with them and unreadable without.
    const raw = ["a", 1, 8, 11, 27, 31, 127].map((c) =>
      typeof c === "string" ? c : String.fromCharCode(c),
    );
    expect(sanitiseStoredError(raw.join(""))).toBe("a");
    expect(sanitiseStoredError("line\tone\nline two")).toBe(
      "line\tone\nline two",
    );
  });

  it("bounds the length, so a proxy error page is not stored whole on every failure", () => {
    const huge = "x".repeat(MAX_STORED_ERROR_CHARS + 500);
    const out = sanitiseStoredError(huge);
    expect(out).toHaveLength(MAX_STORED_ERROR_CHARS + 3);
    expect(out.endsWith("...")).toBe(true);
  });

  it("leaves an ordinary message exactly as it was", () => {
    // The mutation this kills: a sanitiser that mangles normal text would be
    // caught by nothing above, because every case above is about odd input.
    const ordinary = "Dropbox did not respond within 120000ms";
    expect(sanitiseStoredError(ordinary)).toBe(ordinary);
  });
});

describe("recovery after an outage", () => {
  it("un-parks the other reports once a delivery succeeds", async () => {
    const h = makeHarness();
    const result = await runDropboxSyncTick(h.deps);

    expect(result.kind).toBe("synced");
    expect(h.store.clearDeepTransientBackoff).toHaveBeenCalledTimes(1);
    expect(h.store.clearDeepTransientBackoff).toHaveBeenCalledWith(
      SYNC_LEASE_SECONDS,
      RECOVERY_UNPARK_LIMIT,
    );
  });

  it("says nothing when there was nobody to un-park", async () => {
    // The normal case is zero: nothing is parked, so every successful delivery
    // would otherwise add a line saying so. A survivor in the mutation battery,
    // and the reason it is worth an assertion rather than a shrug is that the
    // sweeper delivers on a thirty second tick, so "harmless noise" here means
    // doubling the log volume of the busiest path in the service.
    const h = makeHarness();
    h.store.clearDeepTransientBackoff.mockResolvedValue(0);
    const info = vi.spyOn(logger, "info").mockImplementation(() => logger);

    await runDropboxSyncTick(h.deps);

    const released = info.mock.calls.filter((call) =>
      String(call[1]).includes("waiting out a long Dropbox backoff"),
    );
    expect(released).toHaveLength(0);
  });

  it("hands it the CONFIGURED lease, not the default", async () => {
    // The lease is the discriminator that keeps this from releasing a live
    // lease, so passing a different number than `claim` was given would make
    // the guard wrong in exactly the direction that causes two workers to
    // upload the same report. A hard-coded SYNC_LEASE_SECONDS passes the test
    // above and fails this one.
    const h = makeHarness({ config: { leaseSeconds: 47 } });
    await runDropboxSyncTick(h.deps);

    expect(h.store.claim).toHaveBeenCalledWith(7, 4, 47);
    expect(h.store.clearDeepTransientBackoff).toHaveBeenCalledWith(
      47,
      RECOVERY_UNPARK_LIMIT,
    );
  });

  it("records the success BEFORE un-parking anyone else", async () => {
    const h = makeHarness();
    await runDropboxSyncTick(h.deps);

    expect(h.order.indexOf("recordSuccess")).toBeGreaterThanOrEqual(0);
    expect(h.order.indexOf("clearDeepTransientBackoff")).toBeGreaterThan(
      h.order.indexOf("recordSuccess"),
    );
  });

  it("still reports the delivery as succeeded when un-parking throws", async () => {
    // The upload happened and is already recorded. A throw from bookkeeping
    // about OTHER rows turning this into a crashed tick would report a
    // delivered report as undelivered, which is the shape that has burned this
    // repo before on the delete route.
    const h = makeHarness();
    h.store.clearDeepTransientBackoff.mockRejectedValue(
      new Error("connection terminated"),
    );
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does NOT un-park anyone when the delivery failed", async () => {
    // A failure is not evidence that Dropbox is healthy. Releasing the parked
    // reports here would turn the backoff into a busy loop precisely during an
    // outage, which is the opposite of what this feature is for.
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503 from Dropbox", "transient");
      }),
    });
    vi.spyOn(logger, "warn").mockImplementation(() => logger);

    const result = await runDropboxSyncTick(h.deps);

    expect(result.kind).toBe("failed");
    expect(h.store.clearDeepTransientBackoff).not.toHaveBeenCalled();
  });
});

describe("a failure that cannot be recorded", () => {
  function harnessWhoseBookkeepingFails() {
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503 from Dropbox", "transient");
      }),
    });
    h.store.recordTransientFailure.mockRejectedValue(
      new Error('invalid byte sequence for encoding "UTF8": 0x00'),
    );
    return h;
  }

  it("stops picking the report up after the bounded number of attempts", async () => {
    const h = harnessWhoseBookkeepingFails();
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    vi.spyOn(logger, "error").mockImplementation(() => logger);

    for (let i = 0; i < MAX_UNRECORDED_FAILURES; i++) {
      expect((await runDropboxSyncTick(h.deps)).kind).toBe("failed");
    }
    // The bound: the next pass finds nothing to do rather than trying again.
    const after = await runDropboxSyncTick(h.deps);
    expect(after.kind).toBe("deferred");
  });

  it("does not even CLAIM a quarantined report", async () => {
    // Claiming it would take the tick and write the lease, so the loop would
    // keep its shape and only lose its last step. Asserting the outcome kind
    // alone does not catch that.
    const h = harnessWhoseBookkeepingFails();
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    vi.spyOn(logger, "error").mockImplementation(() => logger);

    for (let i = 0; i < MAX_UNRECORDED_FAILURES; i++) {
      await runDropboxSyncTick(h.deps);
    }
    const claimsBefore = h.store.claim.mock.calls.length;
    await runDropboxSyncTick(h.deps);
    expect(h.store.claim.mock.calls.length).toBe(claimsBefore);
  });

  it("says so where a person will see it, once, when it gives up", async () => {
    const h = harnessWhoseBookkeepingFails();
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);

    for (let i = 0; i < MAX_UNRECORDED_FAILURES; i++) {
      await runDropboxSyncTick(h.deps);
    }
    const givingUp = error.mock.calls.filter((call) =>
      String(call[1]).includes("giving up on a report"),
    );
    expect(givingUp).toHaveLength(1);
  });

  it("resets the count when a bookkeeping write lands, so blips never accumulate", async () => {
    // Without the reset, three failures spread over three weeks quarantine a
    // report whose database is perfectly healthy. This is the assertion that
    // makes the counter mean CONSECUTIVE rather than TOTAL.
    const h = harnessWhoseBookkeepingFails();
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    vi.spyOn(logger, "error").mockImplementation(() => logger);

    await runDropboxSyncTick(h.deps);
    await runDropboxSyncTick(h.deps);
    h.store.recordTransientFailure.mockResolvedValue(undefined);
    await runDropboxSyncTick(h.deps);
    h.store.recordTransientFailure.mockRejectedValue(new Error("0x00 again"));
    await runDropboxSyncTick(h.deps);
    await runDropboxSyncTick(h.deps);

    // Five failures, but never three in a row, so it is still being tried.
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("failed");
  });

  it("sends the store a sanitised message while the log keeps the raw one", async () => {
    const raw = `503 from Dropbox${String.fromCharCode(0)}tail`;
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError(raw, "transient");
      }),
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);

    await runDropboxSyncTick(h.deps);

    expect(h.store.recordTransientFailure).toHaveBeenCalledWith(
      7,
      "503 from Dropboxtail",
      BACKOFF_BASE_MS,
    );
    // The byte that breaks the write is the detail a person diagnosing it
    // needs, so it must survive into the log even though it cannot be stored.
    expect(
      String(warn.mock.calls[0]?.[0] && JSON.stringify(warn.mock.calls[0][0])),
    ).toContain("u0000");
  });
});

describe("review follow-ups", () => {
  it("raises the quarantine alarm AGAIN after a recovery and a second outage", async () => {
    // The latch has to be RELEASED by real work, or the second outage is
    // silent. Setting a boolean is the obvious half; clearing it is the half
    // that makes the alarm mean anything the second time.
    const h = makeHarness({ candidates: [makeCandidate({ reportId: 1 })] });
    const failing = async () => {
      throw new DropboxSyncError("503", "transient");
    };
    h.uploader.uploadPdf.mockImplementation(failing);
    h.store.recordTransientFailure.mockRejectedValue(new Error("0x00"));
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const alarms = () =>
      error.mock.calls.filter((call) =>
        String(call[1]).includes("every report currently behind has been"),
      ).length;

    for (let i = 0; i < MAX_UNRECORDED_FAILURES + 2; i++) {
      await runDropboxSyncTick(h.deps);
    }
    expect(alarms()).toBe(1);

    // REAL WORK releases the latch, not the test helper. The first version of
    // this called `resetQuarantineForTests()` here, which clears the latch too,
    // so the test passed with the production reset deleted: it proved the test
    // helper worked. Instead a SECOND, un-quarantined report arrives and is
    // delivered, which is the path that actually has to release it.
    h.store.listCandidates.mockImplementation(async () => ({
      candidates: [makeCandidate({ reportId: 2 })],
      now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
    }));
    h.uploader.uploadPdf.mockImplementation(async () => {});
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("synced");

    // Second outage, now on report 2.
    h.uploader.uploadPdf.mockImplementation(failing);
    for (let i = 0; i < MAX_UNRECORDED_FAILURES + 2; i++) {
      await runDropboxSyncTick(h.deps);
    }
    expect(alarms()).toBe(2);
  });

  it("says how many reports it released, when it released any", async () => {
    // THE LIVE RECORDER for the negative assertion further up. "says nothing
    // when there was nobody to un-park" filters info calls for a substring and
    // expects zero, which is also what it gets if the log line is deleted, the
    // wording changes, or the guard is inverted. Nothing ever proved that
    // substring matches a real line, so the negative test was measuring a dead
    // instrument. Found by review.
    const h = makeHarness();
    h.store.clearDeepTransientBackoff.mockResolvedValue(4);
    const info = vi.spyOn(logger, "info").mockImplementation(() => logger);

    await runDropboxSyncTick(h.deps);

    const released = info.mock.calls.filter((call) =>
      String(call[1]).includes("waiting out a long Dropbox backoff"),
    );
    expect(released).toHaveLength(1);
    expect(released[0]?.[0]).toMatchObject({
      reportId: 7,
      unparked: 4,
      leaseSeconds: SYNC_LEASE_SECONDS,
    });
  });

  it("sanitises the message on the PERMANENT path too, not just the transient one", async () => {
    // The twin, for the third time in this repo. The only existing test that
    // asserted recordPermanentFailure's arguments passed a message with no
    // control characters, so `sanitiseStoredError` was an identity function
    // there and deleting the wrapper produced an identical call.
    const raw = `too large${String.fromCharCode(0)}tail`;
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError(raw, "permanent");
      }),
    });
    vi.spyOn(logger, "error").mockImplementation(() => logger);

    await runDropboxSyncTick(h.deps);

    expect(h.store.recordPermanentFailure).toHaveBeenCalledWith(
      7,
      "too largetail",
    );
  });
});

describe("every writer of last_error sanitises", () => {
  // A SOURCE SCAN, because one of the three writers cannot be reached by a
  // behavioural test: `deadLetter`'s message is built from two integers, so
  // sanitising it is an identity function and a test could not tell the
  // difference. That is exactly how the third writer got missed in the first
  // place. The property is about the SOURCE, so the scan is the right shape.
  const source = readFileSync(
    fileURLToPath(new URL("./dropbox-sync-runner.ts", import.meta.url)),
    "utf8",
  );

  // DERIVED FROM THE STORE, not from a hard-coded list of three method names.
  // The first version listed the names, so a FOURTH store method that writes
  // this column would not match the regex, the count check would still see 3,
  // and both assertions would stay green with the new writer unsanitised. That
  // is the exact class of change the scan exists to catch. Found by the red
  // team. `dropbox-sync-store-sql-shape.test.ts` derives its own writer set the
  // same way, from the assignment rather than from a name.
  const storeSource = readFileSync(
    fileURLToPath(new URL("./dropbox-sync-store.ts", import.meta.url)),
    "utf8",
  );

  /** Every store function whose body assigns `lastError` to something non-null. */
  function storeWritersOfLastError(): string[] {
    const names: string[] = [];
    let current = "";
    for (const line of storeSource.split("\n")) {
      const fn = /^async function (\w+)\(/.exec(line);
      if (fn) current = fn[1];
      // The VALUE is captured and tested, not peeked at with a negative
      // lookahead. `/^\s*lastError:\s*(?!null)/` backtracks the `\s*` to zero
      // width, the lookahead then succeeds against the SPACE, and the pattern
      // matched `lastError: null` too, pulling `recordSuccess` in as a writer
      // of a message it does not write.
      const write = /^\s*lastError:\s*(.+?),?\s*$/.exec(line);
      if (write && current && !write[1].startsWith("null")) {
        names.push(current);
      }
    }
    return [...new Set(names)];
  }

  const storeWriters = storeWritersOfLastError();

  // Index-based, not `indexOf(line)`: two call sites formatted identically
  // would both resolve to the first one's region, and the second could be
  // unsanitised. Also red team.
  const lines = source.split("\n");
  const callSites = lines
    .map((line, i) => ({ line, i }))
    .filter(({ line }) =>
      storeWriters.some((name) => line.includes(`store.${name}(`)),
    );

  it("finds a writer in the store for every call site, and vice versa", () => {
    // Both instrument checks at once: the store scan must find writers, and the
    // runner scan must find a call for each of them.
    expect(storeWriters.length).toBeGreaterThanOrEqual(3);
    expect(callSites.length).toBeGreaterThanOrEqual(storeWriters.length);
    for (const name of storeWriters) {
      expect(
        callSites.some(({ line }) => line.includes(`store.${name}(`)),
        `the store writes last_error in ${name} but nothing in the runner calls it`,
      ).toBe(true);
    }
  });

  it("routes every stored message through sanitiseStoredError", () => {
    for (const { line, i } of callSites) {
      // The call can wrap, so look at this line and the next few.
      const region = lines.slice(i, i + 8).join("\n");
      expect(
        region.includes("sanitiseStoredError("),
        `a writer of last_error does not sanitise its message: ${line.trim()}`,
      ).toBe(true);
    }
  });
});

describe("red team follow-ups", () => {
  it("a SUCCESSFUL DELIVERY clears the un-recorded-failure count, not just a landed failure write", async () => {
    // THE CRITICAL. The counter is named, documented and tested as CONSECUTIVE,
    // and it was cleared only when a FAILURE write landed. A report that failed
    // to record once a week, delivering perfectly in between, reached the cap
    // in three weeks and was quarantined for the life of the process against a
    // healthy database, with the alarm telling an operator to restart.
    const h = makeHarness();
    const failing = async () => {
      throw new DropboxSyncError("503", "transient");
    };
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    vi.spyOn(logger, "error").mockImplementation(() => logger);

    // Two unrecordable failures.
    h.uploader.uploadPdf.mockImplementation(failing);
    h.store.recordTransientFailure.mockRejectedValue(new Error("0x00"));
    await runDropboxSyncTick(h.deps);
    await runDropboxSyncTick(h.deps);

    // A clean delivery in between. This is the write the fix added.
    h.uploader.uploadPdf.mockImplementation(async () => {});
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("synced");

    // Two more unrecordable failures. Four in total, never three in a row.
    h.uploader.uploadPdf.mockImplementation(failing);
    await runDropboxSyncTick(h.deps);
    await runDropboxSyncTick(h.deps);

    // Still being tried. Without the reset on success this is "deferred".
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("failed");
  });

  it("reports a refused lease as an error to act on, not as a passing blip", async () => {
    // The RangeError branch had zero coverage: the only test driving this catch
    // rejected with a plain Error, so deleting the whole branch left the suite
    // green. A RangeError here means the discriminator that protects a live
    // lease was handed a value that would have broken it.
    const h = makeHarness();
    h.store.clearDeepTransientBackoff.mockRejectedValue(
      new RangeError("the recovery statement needs a positive whole row limit"),
    );
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);

    const result = await runDropboxSyncTick(h.deps);

    expect(result.kind).toBe("synced");
    expect(
      error.mock.calls.filter((call) =>
        String(call[1]).includes("refused to release parked reports"),
      ),
    ).toHaveLength(1);
    // And NOT reported as the ordinary transient warning.
    expect(warn).not.toHaveBeenCalled();
  });

  it("clears the quarantine alarm latch when the CONDITION lifts, not only when something is delivered", async () => {
    // The latch was cleared inside `if (chosen)`, which is strictly narrower
    // than the negation of the fire condition: a newly-behind report still
    // inside its quiet period makes the condition false while nothing is
    // chosen. Quarantine that one too and the escalation was silent.
    const h = makeHarness({ candidates: [makeCandidate({ reportId: 1 })] });
    h.uploader.uploadPdf.mockImplementation(async () => {
      throw new DropboxSyncError("503", "transient");
    });
    h.store.recordTransientFailure.mockRejectedValue(new Error("0x00"));
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const alarms = () =>
      error.mock.calls.filter((call) =>
        String(call[1]).includes("every report currently behind has been"),
      ).length;

    for (let i = 0; i < MAX_UNRECORDED_FAILURES + 1; i++) {
      await runDropboxSyncTick(h.deps);
    }
    expect(alarms()).toBe(1);

    // A second report arrives that is NOT quarantined and NOT eligible: it is
    // still inside its quiet period. Nothing is chosen, but the condition lifts.
    h.store.listCandidates.mockImplementation(async () => ({
      candidates: [
        makeCandidate({ reportId: 1 }),
        makeCandidate({ reportId: 2 }),
      ],
      now: t(BASE + 1),
    }));
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("deferred");

    // Now report 2 is quarantined too, so the condition returns. The alarm has
    // to speak again: this is the escalation an operator needs.
    h.store.listCandidates.mockImplementation(async () => ({
      candidates: [
        makeCandidate({ reportId: 1 }),
        makeCandidate({ reportId: 2 }),
      ],
      now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
    }));
    for (let i = 0; i < MAX_UNRECORDED_FAILURES + 1; i++) {
      await runDropboxSyncTick(h.deps);
    }
    expect(alarms()).toBe(2);
  });
});

describe("a misconfigured lease", () => {
  it("refuses to run the tick at all, rather than claiming with a lease that means nothing", async () => {
    // `leaseSecondsOf` validates at the single point of resolution, so a bad
    // configured lease cannot reach EITHER consumer. It matters at both: a zero
    // makes `claim` write `retry_after = now()` and delete the exclusion the
    // lease exists for, and it makes the recovery statement's comparison admit
    // live leases. Throwing here is reported by the poller as a broken loop,
    // which is the right volume for a configuration error.
    for (const bad of [0, -1, 0.5]) {
      const h = makeHarness({ config: { leaseSeconds: bad } });
      await expect(runDropboxSyncTick(h.deps)).rejects.toThrow(RangeError);
      expect(h.store.claim).not.toHaveBeenCalled();
    }
  });

  it("runs normally on the configured lease when it is a usable value", async () => {
    // The other half, so the test above cannot pass by the tick being broken
    // for some unrelated reason.
    const h = makeHarness({ config: { leaseSeconds: 47 } });
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("synced");
    expect(h.store.claim).toHaveBeenCalledWith(7, 4, 47);
  });
});

/**
 * A tick spent on a report that did nothing.
 *
 * The starvation this fixes is invisible to every other test in this file,
 * measured rather than assumed: the whole change landed with all 1647 tests in
 * this package green, because not one of them drives a second eligible
 * candidate behind an inert first one. That is the shape these have to have,
 * and any of them that passes on the old code is not testing the change.
 *
 * TWO CANDIDATES, NOT ONE, in every case below. With a single candidate the
 * walk has nothing to move on to, so the old and the new code agree exactly and
 * the test measures nothing. The assertion that matters is always about the
 * SECOND report.
 */
describe("a tick whose first attempt does nothing", () => {
  const HEALTHY = 8;

  /** Two eligible reports, oldest-behind first, distinguishable by id. */
  function twoCandidates(firstOver: Partial<SyncCandidate> = {}) {
    return [
      makeCandidate({ reportId: 7, behindSince: t(BASE), ...firstOver }),
      makeCandidate({
        reportId: HEALTHY,
        projectId: 9,
        behindSince: t(BASE + 1),
      }),
    ];
  }

  /**
   * Make the post-render read answer per report rather than uniformly.
   *
   * The harness returns one stored render for every id, which is what makes it
   * readable for single-candidate tests and useless here: report 7 has to lose
   * its render race while report 8 does not. Pushed into `order` by hand so the
   * call sequence stays as legible as the harness's own.
   */
  function staleRenderFor(h: Harness, staleId: number) {
    h.store.readStoredPdfRender.mockImplementation(async (id: number) => {
      h.order.push("readStoredPdfRender");
      return {
        // Below the candidate's revision of 3, so `syncOne` refuses to upload
        // a file older than the report and releases without counting a failure.
        pdfRevision: id === staleId ? 2 : 3,
        pdfLayoutVersion: STORED_LAYOUT,
        pdfProjectName: STORED_PROJECT_NAME,
      };
    });
  }

  it("delivers the next eligible report when the first one lost its render race", async () => {
    const h = makeHarness({ candidates: twoCandidates() });
    staleRenderFor(h, 7);

    const result = await runDropboxSyncTick(h.deps);

    // The whole card in three assertions. Report 7 is released untouched, and
    // report 8 reaches the general contractor in the SAME tick rather than in
    // some later one that report 7 would have owned just as completely.
    expect(h.store.release).toHaveBeenCalledWith(7, RENDER_RACE_RETRY_MS);
    expect(h.uploader.uploadPdf).toHaveBeenCalledTimes(1);
    expect(h.uploader.uploadPdf.mock.calls[0][0]).toContain("report-8.pdf");
    expect(result).toEqual({
      kind: "synced",
      reportId: HEALTHY,
      syncedRevision: 3,
    });
  });

  it("delivers the next eligible report when another worker holds the first", async () => {
    const h = makeHarness({ candidates: twoCandidates() });
    h.store.claim.mockImplementation(async (id: number) => {
      h.order.push("claim");
      return id !== 7;
    });

    const result = await runDropboxSyncTick(h.deps);

    // A lost claim costs nothing at all: no render, no write, no counter. It is
    // the cheapest inert outcome and the clearest case for continuing.
    expect(h.store.claim).toHaveBeenCalledWith(7, 4, SYNC_LEASE_SECONDS);
    expect(h.uploader.uploadPdf.mock.calls[0][0]).toContain("report-8.pdf");
    expect(result.kind).toBe("synced");
  });

  it("still renders only the reports it attempts, not the whole window", async () => {
    // The cost side of the same change. `ensureFreshPdf` is the expensive call
    // and the reason the bound exists; a walk that rendered every eligible
    // candidate before choosing would be a worse bug than the one being fixed.
    //
    // FOUR CANDIDATES AGAINST A BOUND OF TWO, and the shape is the whole test.
    // With two candidates and a walk that attempts both, the window and the
    // attempted set are the same set, so "not the whole window" has nothing to
    // exclude and a render-everything-then-choose implementation measures
    // identical. Reports 9 and 10 exist only so that there is something the
    // assertion can prove was never rendered.
    const h = makeHarness({
      candidates: [7, 8, 9, 10].map((reportId, i) =>
        makeCandidate({
          reportId,
          projectId: reportId,
          behindSince: t(BASE + i),
        }),
      ),
      config: { maxAttemptsPerTick: 2 },
    });
    // Every render hands back a stale file, so both attempts are inert and the
    // walk stops on the bound rather than on a delivery.
    h.store.readStoredPdfRender.mockImplementation(async () => {
      h.order.push("readStoredPdfRender");
      return {
        pdfRevision: 2,
        pdfLayoutVersion: STORED_LAYOUT,
        pdfProjectName: STORED_PROJECT_NAME,
      };
    });

    await runDropboxSyncTick(h.deps);

    expect(h.ensureFreshPdf.mock.calls.map((call) => call[0])).toEqual([7, 8]);
  });
});

/**
 * The other half, and the one that keeps the change from becoming a hammer.
 *
 * Continuing on an outcome that DID something would be the regression this
 * introduces, and each of these outcomes is a different reason not to. They are
 * separate tests rather than a loop because the reasons do not generalise: one
 * is about a person waiting, one about a cap, one about not retrying a service
 * that just failed.
 */
describe("a tick whose first attempt does something", () => {
  function twoCandidates() {
    return [
      makeCandidate({ reportId: 7, behindSince: t(BASE) }),
      makeCandidate({ reportId: 8, projectId: 9, behindSince: t(BASE + 1) }),
    ];
  }

  it("stops after one delivery", async () => {
    // One delivery per tick is the deliberate cap the file's header states, and
    // it is the property most easily lost by writing the walk as a loop over
    // everything eligible.
    const h = makeHarness({ candidates: twoCandidates() });

    const result = await runDropboxSyncTick(h.deps);

    expect(h.uploader.uploadPdf).toHaveBeenCalledTimes(1);
    expect(h.store.claim).toHaveBeenCalledTimes(1);
    // The part an older test does not already hold: the walk did not go round
    // again. Without this the case is covered by "syncs one report per tick
    // even when several are eligible", over a strictly larger fixture.
    expect(h.store.listCandidates).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
  });

  it("stops on a failure rather than retrying Dropbox in the same tick", async () => {
    // A transient failure has just written a backoff, so report 7 is no longer
    // at the head and the queue moves on its own. Continuing would mean asking
    // Dropbox again immediately after Dropbox refused, which is the traffic the
    // backoff curve exists to prevent.
    const h = makeHarness({
      candidates: twoCandidates(),
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("Dropbox said 503", "transient");
      }),
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result.kind).toBe("failed");
    expect(h.store.recordTransientFailure).toHaveBeenCalledWith(
      7,
      expect.stringContaining("503"),
      BACKOFF_BASE_MS,
    );
    expect(h.store.recordTransientFailure).toHaveBeenCalledTimes(1);
    expect(h.store.claim).toHaveBeenCalledTimes(1);
    expect(h.store.claim).not.toHaveBeenCalledWith(8, expect.anything());
  });

  it("walks on to a report that needs no redraw when the head one stands aside", async () => {
    // THE WHOLE POINT OF THE CARD, and it used to assert the opposite. This
    // outcome stopped the tick while a blanket check at the top yielded on the
    // same condition, so continuing would have stepped past that guarantee.
    // With the yield decided per report at the render, stopping means one
    // report at the head of the queue costs the tick, and the report behind it
    // may need no render at all. That delivery is the one the general
    // contractor was not getting while somebody downloaded reports.
    //
    // Report 7 is behind and needs a redraw; report 8 does not. Both are
    // eligible, and the tick must reach the second one.
    const h = makeHarness({
      candidates: twoCandidates(),
      standAside: (reportId) => reportId === 7,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 8, syncedRevision: 3 });
    // The one that stood aside gave its lease straight back, and was not
    // counted as a failure of any kind.
    expect(h.store.release).toHaveBeenCalledWith(7, RENDER_RACE_RETRY_MS);
    expect(h.store.recordTransientFailure).not.toHaveBeenCalled();
    expect(h.store.deadLetter).not.toHaveBeenCalled();
    // Asked about each report in turn, not once for the tick.
    expect(h.ensureFreshPdf.mock.calls.map((call) => call[0])).toEqual([7, 8]);
  });

  it("stops when the file on disk is the file already delivered", async () => {
    // A write landed and the row leaves the behind set, so this report cannot
    // starve anything on the next tick either. Continuing would buy a second
    // render in a tick that already spent one, for a report nobody is waiting
    // on.
    const h = makeHarness({
      candidates: [
        makeCandidate({
          reportId: 7,
          syncedRevision: 3,
          syncedLayoutVersion: PDF_LAYOUT_VERSION,
          syncedProjectName: STORED_PROJECT_NAME,
        }),
        makeCandidate({ reportId: 8, projectId: 9, behindSince: t(BASE + 1) }),
      ],
      pdfLayoutVersion: PDF_LAYOUT_VERSION,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "nothing-newer", reportId: 7 });
    expect(h.store.recordNothingToSend).toHaveBeenCalledWith(7);
    expect(h.store.claim).toHaveBeenCalledTimes(1);
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
  });
});

/**
 * The bound on how much one tick may try.
 *
 * Driven through the config rather than by staging enough inert reports to hit
 * the real constant, so the test is about the bound and not about the fixture.
 * The default's own value is asserted separately, below, because a test that
 * only ever supplies its own number cannot notice the shipped one changing.
 */
describe("the attempt bound", () => {
  /** Four eligible reports, every one of them held by another worker. */
  function fourRaced(h: Harness) {
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      return false;
    });
  }

  // SIZED FROM THE CONSTANT, not a fixed four. The last test in this describe
  // asserts the walk spends exactly `SYNC_MAX_ATTEMPTS_PER_TICK` attempts, and
  // with a hard-coded four a shipped bound of five would run out of candidates
  // and go red for a reason that has nothing to do with the property.
  const fourCandidates = () =>
    Array.from(
      { length: Math.max(4, SYNC_MAX_ATTEMPTS_PER_TICK + 1) },
      (_, i) =>
        makeCandidate({
          reportId: 7 + i,
          projectId: 7 + i,
          behindSince: t(BASE + i),
        }),
    );

  it("stops trying after the configured number of attempts", async () => {
    const h = makeHarness({
      candidates: fourCandidates(),
      config: { maxAttemptsPerTick: 2 },
    });
    fourRaced(h);

    const result = await runDropboxSyncTick(h.deps);

    expect(h.store.claim).toHaveBeenCalledTimes(2);
    expect(h.store.claim.mock.calls.map((call) => call[0])).toEqual([7, 8]);
    // The last attempt's own outcome, which is the honest answer: nothing was
    // delivered and the reason is the reason the final attempt gave.
    expect(result).toEqual({ kind: "raced", reportId: 8 });
  });

  it("says so when the bound is what stopped it, rather than dropping the rest silently", async () => {
    // The starvation is otherwise completely silent. Each attempt logs its own
    // reason correctly, and the poller's stall detector only fires on a tick
    // that never SETTLES, which these do, promptly.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const BOUND = 2;
    const candidates = fourCandidates();
    const h = makeHarness({
      candidates,
      config: { maxAttemptsPerTick: BOUND },
    });
    fourRaced(h);

    await runDropboxSyncTick(h.deps);

    // DERIVED FROM THE FIXTURE, not written down. `fourCandidates` sizes itself
    // from `SYNC_MAX_ATTEMPTS_PER_TICK` so this test survives that constant
    // moving, and a hard-coded expectation here would put the coupling straight
    // back: a shipped bound of five grows the fixture to six and the count
    // becomes four. The fixture's own size is asserted below, so this stays a
    // real expectation rather than an actual compared against an actual.
    expect(candidates.length).toBeGreaterThan(BOUND);
    // The field is named for what it counts. The final read excludes
    // the reports this tick already tried, and the one being attempted on that
    // pass is then excluded too, so what is left is the number of reports this
    // tick could have delivered and did not. Reporting the raw eligible count
    // put a number in the log one above what the sentence beside it claims.
    expect(warn).toHaveBeenCalledWith(
      {
        maxAttempts: BOUND,
        untried: candidates.length - BOUND,
        window: SYNC_CANDIDATE_WINDOW,
      },
      expect.stringContaining("attempt bound"),
    );
  });

  it("does not cry starvation when the bound and the queue ran out together", async () => {
    // The other direction, and the reason the line carries a condition rather
    // than firing whenever a tick delivers nothing.
    //
    // TWO candidates against a bound of TWO, deliberately. That is the only
    // shape that reaches the bound branch with nothing left over: the second
    // pass's read offers exactly the report being attempted, so `eligible` is
    // one long and there is no untried report to warn about. Relaxing the
    // comparison to "one or more" measured green against a bound of three and
    // two candidates, because that fixture never reaches this branch at all, it
    // leaves through the empty-queue return above. Found by mutation.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const h = makeHarness({
      candidates: fourCandidates().slice(0, 2),
      config: { maxAttemptsPerTick: 2 },
    });
    fourRaced(h);

    await runDropboxSyncTick(h.deps);

    expect(h.store.claim).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("attempt bound"),
    );
  });

  it("does not cry starvation when the queue drained before the bound", async () => {
    // The path the fixture above used to take, kept as its own case rather than
    // deleted: the walk ran out of eligible reports with an attempt still in
    // hand, which is an ordinary quiet tick.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const h = makeHarness({
      candidates: fourCandidates().slice(0, 2),
      config: { maxAttemptsPerTick: 3 },
    });
    fourRaced(h);

    await runDropboxSyncTick(h.deps);

    expect(h.store.claim).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("attempt bound"),
    );
  });

  it("ships a bound above one, so the fix is actually on by default", async () => {
    // The shipped value, asserted on its own. Every test above supplies its own
    // number, so all of them would pass with the default at 1, which is exactly
    // the old behaviour. Reported as a property rather than as an equality: the
    // number is a cost decision that may be tuned, the fix being ON is not.
    expect(SYNC_MAX_ATTEMPTS_PER_TICK).toBeGreaterThan(1);

    const h = makeHarness({ candidates: fourCandidates() });
    fourRaced(h);

    await runDropboxSyncTick(h.deps);

    expect(h.store.claim.mock.calls.length).toBe(SYNC_MAX_ATTEMPTS_PER_TICK);
  });

  it("refuses a bound that would deliver nothing, rather than clamping it", async () => {
    // Zero is what a mis-typed configuration value looks like, and clamping it
    // would leave the sweeper reading candidates and delivering nothing for
    // ever with every other signal in the file healthy. A throw is reported by
    // the poller as a broken loop, which is the honest description.
    //
    // BOTH ENDS, and the upper one is the end the constant's docblock actually
    // argues about: its case is that a tick rendering the whole window would
    // spend minutes of event loop to deliver one report. A validator that
    // refuses 0 and accepts 25 enforces the bound nobody was worried about.
    for (const bad of [0, -1, 1.5, SYNC_CANDIDATE_WINDOW + 1, 1_000]) {
      const h = makeHarness({ config: { maxAttemptsPerTick: bad } });
      await expect(runDropboxSyncTick(h.deps)).rejects.toThrow(RangeError);
      expect(h.store.claim).not.toHaveBeenCalled();
    }
  });

  it("refuses a bound above the window this tick will actually use", async () => {
    // Checking against the constant accepted a bound of three beside a window
    // of one, and with a read per pass that configuration really does make
    // three attempts: each read excludes what the last attempt touched and
    // offers the next row. The ceiling has to follow the resolved window.
    const h = makeHarness({
      config: { candidateWindow: 1, maxAttemptsPerTick: 3 },
    });
    await expect(runDropboxSyncTick(h.deps)).rejects.toThrow(RangeError);
    expect(h.store.claim).not.toHaveBeenCalled();

    // A window below one is refused too, and by name. Once the ceiling is
    // derived from the window, a zero window would otherwise throw about
    // `maxAttemptsPerTick`, which is the wrong setting to send someone to.
    const zeroWindow = makeHarness({ config: { candidateWindow: 0 } });
    await expect(runDropboxSyncTick(zeroWindow.deps)).rejects.toThrow(
      /candidateWindow/,
    );

    // And the same bound is accepted when the window can carry it.
    const fits = makeHarness({
      config: { candidateWindow: 1, maxAttemptsPerTick: 1 },
    });
    expect((await runDropboxSyncTick(fits.deps)).kind).toBe("synced");
  });

  it("says once, not twice a minute, that the bound is costing a delivery", async () => {
    // The state this warns about can last, and the tick repeats every thirty
    // seconds. The all-quarantined error twenty lines away is latched for
    // exactly this reason, and its comment is the argument: a thirty second
    // tick turns a harmless line into double the log volume of the busiest
    // path.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const h = makeHarness({
      candidates: fourCandidates(),
      config: { maxAttemptsPerTick: 2 },
    });
    fourRaced(h);

    await runDropboxSyncTick(h.deps);
    await runDropboxSyncTick(h.deps);
    await runDropboxSyncTick(h.deps);

    const bound = warn.mock.calls.filter((call) =>
      String(call[1]).includes("attempt bound"),
    );
    expect(bound).toHaveLength(1);
  });

  it("says it again after a quiet tick, not once per process", async () => {
    // The latch used to clear only where an attempt produced a stopping
    // outcome, so a tick that found nothing behind left it set and every later
    // bound was silent for the life of the process. An idle tick is the most
    // ordinary way the state goes away, which made this the likeliest path to
    // it. Found by the outside model.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const h = makeHarness({
      candidates: fourCandidates(),
      config: { maxAttemptsPerTick: 2 },
    });
    fourRaced(h);

    await runDropboxSyncTick(h.deps);
    // Nothing behind at all: the tick returns idle without attempting anything.
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      return { candidates: [], now: t(BASE + SYNC_QUIET_PERIOD_MS + 1) };
    });
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("idle");
    // And the state comes back.
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      return {
        candidates: fourCandidates(),
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    });
    await runDropboxSyncTick(h.deps);

    const bound = warn.mock.calls.filter((call) =>
      String(call[1]).includes("attempt bound"),
    );
    expect(bound).toHaveLength(2);
  });

  it("keeps the latch through a tick that yielded to a person", async () => {
    // The counterpart to the idle case, and it goes the other way on purpose.
    // A tick that stood aside observed CONTENTION, not the queue's health, so
    // it is not evidence that the state went away. Clearing on it would turn a
    // busy period into the warning every other tick, which is the volume the
    // latch exists to prevent.
    //
    // The rule used to come for free: a blanket check returned before the latch
    // was cleared. It is now an explicit restore in the walk, because the yield
    // happens per report and far below that line, so this test is the only
    // thing standing between deleting the restore and a warning twice a minute
    // for as long as people keep downloading.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    let busy = false;
    const h = makeHarness({
      candidates: fourCandidates(),
      config: { maxAttemptsPerTick: 2 },
      standAside: () => busy,
    });
    fourRaced(h);

    // Tick one: every claim refused, the bound is reached, the warning fires
    // and the latch is set.
    await runDropboxSyncTick(h.deps);

    // Tick two stands aside, and it MUST NOT REACH THE BOUND. That is the whole
    // fixture: the bound's own branch re-sets the latch, so a middle tick that
    // reaches it would keep the latch by accident and this test would pass with
    // the restore deleted. One candidate, claimed, standing aside: the walk
    // continues, finds nothing else eligible, and ends on that outcome.
    busy = true;
    const oneCandidate = fourCandidates().slice(0, 1);
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      return {
        candidates: oneCandidate,
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    });
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      return true;
    });
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("render-busy");

    // Tick three is tick one again. With the latch carried across the middle
    // tick it says nothing; without, it repeats a warning about a state that
    // never went away.
    busy = false;
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      return {
        candidates: fourCandidates(),
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    });
    fourRaced(h);
    await runDropboxSyncTick(h.deps);

    const bound = warn.mock.calls.filter((call) =>
      String(call[1]).includes("attempt bound"),
    );
    expect(bound).toHaveLength(1);
  });

  it("keeps a warning it fired on a tick that also ended by standing aside", async () => {
    // THE ORDERING, which is separate from the rule. The bound branch sets the
    // latch and then returns through the same exit that restores it, so an
    // unconditional restore erases the warning this tick just fired and the
    // next bounded tick repeats it. Reachable whenever every attempt does
    // nothing and the last one stands aside. Found by review, and no earlier
    // test reaches it: they stage a yield that never touches the bound, or a
    // bound that never ends on a yield.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const h = makeHarness({
      candidates: fourCandidates(),
      config: { maxAttemptsPerTick: 2 },
      standAside: () => true,
    });
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      return true;
    });

    const first = await runDropboxSyncTick(h.deps);
    const second = await runDropboxSyncTick(h.deps);

    // Both ticks reached the bound AND ended by standing aside, which is the
    // shape the ordering defect needs.
    expect(first.kind).toBe("render-busy");
    expect(second.kind).toBe("render-busy");
    const bound = warn.mock.calls.filter((call) =>
      String(call[1]).includes("attempt bound"),
    );
    expect(bound).toHaveLength(1);
  });

  it("clears the latch on a tick that stood aside and then delivered", async () => {
    // THE RULE IS ABOUT THE TICK, NOT THE ATTEMPT, and an earlier version got
    // that wrong. Restoring on every attempt that stood aside also restored it
    // for a tick that stood aside and then DELIVERED the next report. That tick
    // read the queue and settled it, so it is evidence the state moved, and
    // carrying the old value forward swallowed the next real warning. Found by
    // cross-model review, and admitted as a residual in the code it replaced.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const h = makeHarness({
      candidates: fourCandidates(),
      config: { maxAttemptsPerTick: 2 },
    });
    fourRaced(h);

    // Tick one reaches the bound and reports it.
    await runDropboxSyncTick(h.deps);

    // Tick two stands aside on the head report and delivers the next one.
    const twoCandidates = fourCandidates().slice(0, 2);
    const headId = twoCandidates[0]!.reportId;
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      return {
        candidates: twoCandidates,
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    });
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      return true;
    });
    h.deps.ensureFreshPdf = h.ensureFreshPdf;
    const standAsideOnHead = vi.fn(async (reportId: number) => {
      h.order.push("ensureFreshPdf");
      return reportId === headId
        ? RENDER_YIELDED
        : "/var/data/pdfs/report-7.pdf";
    });
    h.deps.ensureFreshPdf = standAsideOnHead;
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("synced");

    // Tick three reaches the bound again, on a latch that tick two cleared.
    h.deps.ensureFreshPdf = h.ensureFreshPdf;
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      return {
        candidates: fourCandidates(),
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    });
    fourRaced(h);
    await runDropboxSyncTick(h.deps);

    const bound = warn.mock.calls.filter((call) =>
      String(call[1]).includes("attempt bound"),
    );
    expect(bound).toHaveLength(2);
  });

  it("does not let standing aside silence a bound that was never reported", async () => {
    // THE OTHER HALF OF THE RESTORE, and the mutation the test above cannot
    // reach. Carrying the pre-tick value forward and simply latching TRUE after
    // any yield behave identically once the bound has already been reported.
    // They differ here: a download early in the life of the process would
    // otherwise set the latch on a tick that never reached the bound, and the
    // FIRST real warning would be swallowed. Measured: `= true` in place of the
    // carried value survives every other test in this file.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    let busy = true;
    const h = makeHarness({
      candidates: fourCandidates(),
      config: { maxAttemptsPerTick: 2 },
      standAside: () => busy,
    });
    // Tick one stands aside and never reaches the bound. Nothing has been
    // reported yet, so it has nothing to carry.
    const oneCandidate = fourCandidates().slice(0, 1);
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      return {
        candidates: oneCandidate,
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    });
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      return true;
    });
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("render-busy");

    // Tick two reaches the bound for the first time, and must say so.
    busy = false;
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      return {
        candidates: fourCandidates(),
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    });
    fourRaced(h);
    await runDropboxSyncTick(h.deps);

    const bound = warn.mock.calls.filter((call) =>
      String(call[1]).includes("attempt bound"),
    );
    expect(bound).toHaveLength(1);
  });

  it("says it again once the state has actually been away", async () => {
    // The other half, and the reason the latch is cleared where a tick ends
    // normally rather than only inside its own branch. A latch that never
    // cleared would report the state ending at the moment it next began.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const h = makeHarness({
      candidates: fourCandidates(),
      config: { maxAttemptsPerTick: 2 },
    });
    fourRaced(h);

    await runDropboxSyncTick(h.deps);
    // A tick that delivers: the condition is gone, so the latch clears.
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      return true;
    });
    expect((await runDropboxSyncTick(h.deps)).kind).toBe("synced");
    // And back again.
    fourRaced(h);
    await runDropboxSyncTick(h.deps);

    const bound = warn.mock.calls.filter((call) =>
      String(call[1]).includes("attempt bound"),
    );
    expect(bound).toHaveLength(2);
  });
});

/**
 * The classification itself, asserted over every member of the union.
 *
 * The walk is tested through behaviour above; this is the part that behaviour
 * cannot reach. `idle` and `deferred` are outcomes of a TICK and never of an
 * attempt, so no fixture can drive them into the predicate, and a predicate
 * that is a partial function of its own parameter type is how the next outcome
 * added to `SyncTickResult` silently starts continuing the walk.
 */
describe("endsTheTick", () => {
  it("continues on exactly the three outcomes that touched nothing", () => {
    expect(endsTheTick({ kind: "raced", reportId: 7 })).toBe(false);
    expect(endsTheTick({ kind: "render-race", reportId: 7 })).toBe(false);
    // Moved here from the stopping list. It stopped the tick while a blanket
    // check at the top of the tick yielded on the same condition; that check is
    // gone, and this outcome is now one report standing aside rather than the
    // whole sweeper, released on the same sixty second nudge as a render race.
    expect(endsTheTick({ kind: "render-busy", reportId: 7 })).toBe(false);
  });

  it("stops on every other outcome, including the two an attempt cannot return", () => {
    const stopping: SyncTickResult[] = [
      { kind: "idle" },
      { kind: "deferred", candidates: 3 },
      { kind: "synced", reportId: 7, syncedRevision: 3 },
      { kind: "nothing-newer", reportId: 7 },
      { kind: "failed", reportId: 7, classification: "transient" },
      { kind: "failed", reportId: 7, classification: "permanent" },
    ];

    for (const outcome of stopping) {
      expect(endsTheTick(outcome)).toBe(true);
    }
  });

  it("classifies every member of the union, and executes every classification", () => {
    // THE PREDICATE IS DRIVEN FROM THE RECORD, which is the whole point. The
    // first version of this test asserted one hand-written list against another
    // hand-written list five lines below it and never called `endsTheTick` at
    // all: a tautology that proved the author typed eight strings twice. The
    // compile error on a new union member was real, but clearing it meant
    // adding a key to two literals, and nothing then forced the new kind
    // through an assertion.
    //
    // Now the record IS the expectation. A member added to `SyncTickResult`
    // fails to compile until someone writes down whether it ends the tick, and
    // that answer is executed rather than admired.
    const expected: Record<SyncTickResult["kind"], boolean> = {
      raced: false,
      "render-race": false,
      "render-busy": false,
      idle: true,
      deferred: true,
      synced: true,
      "nothing-newer": true,
      failed: true,
    };
    const sample: Record<SyncTickResult["kind"], SyncTickResult> = {
      raced: { kind: "raced", reportId: 7 },
      "render-race": { kind: "render-race", reportId: 7 },
      "render-busy": { kind: "render-busy", reportId: 7 },
      idle: { kind: "idle" },
      deferred: { kind: "deferred", candidates: 3 },
      synced: { kind: "synced", reportId: 7, syncedRevision: 3 },
      "nothing-newer": { kind: "nothing-newer", reportId: 7 },
      failed: { kind: "failed", reportId: 7, classification: "transient" },
    };

    for (const kind of Object.keys(expected) as SyncTickResult["kind"][]) {
      expect(endsTheTick(sample[kind])).toBe(expected[kind]);
    }
    // And that the loop above was not empty, which is how a table-driven test
    // reports a clean pass over nothing.
    expect(Object.keys(expected)).toHaveLength(8);
  });
});

/**
 * Every attempt decides on facts read for IT, not on the first read of the tick.
 *
 * Found by the outside model against the first version of the walk, which read
 * the window once and then worked through it. `ensureFreshPdf` runs for
 * seconds, so every candidate after the first was being judged on a snapshot
 * taken before that render: its eligibility, its revision, and its jobsite name.
 */
describe("the freshness of each attempt", () => {
  it("freezes a never-delivered report's Dropbox path from the name read for ITS attempt", () => {
    // The sharpest consequence, and the reason this is not a tidiness point.
    // `syncOne` computes `dropbox_path` from `candidate.projectName` for a
    // report that has never been delivered, and NOTHING ever recomputes it. A
    // rename landing while an earlier report rendered would have been frozen
    // out of the client's folder name permanently.
    const RENAMED = "Willow Bend East";
    const reads = [
      [
        makeCandidate({ reportId: 7, behindSince: t(BASE) }),
        makeCandidate({
          reportId: 8,
          projectId: 9,
          projectName: "Willow Bend",
          behindSince: t(BASE + 1),
        }),
      ],
      [
        makeCandidate({
          reportId: 8,
          projectId: 9,
          projectName: RENAMED,
          behindSince: t(BASE + 1),
        }),
      ],
    ];
    const h = makeHarness();
    let read = 0;
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      const candidates = reads[Math.min(read, reads.length - 1)];
      read += 1;
      return { candidates, now: t(BASE + SYNC_QUIET_PERIOD_MS + 1) };
    });
    // Report 7 loses its render race, so the walk moves on and report 8 is
    // attempted on the SECOND read.
    h.store.readStoredPdfRender.mockImplementation(async (id: number) => {
      h.order.push("readStoredPdfRender");
      return {
        pdfRevision: id === 7 ? 2 : 3,
        pdfLayoutVersion: STORED_LAYOUT,
        pdfProjectName: id === 7 ? STORED_PROJECT_NAME : RENAMED,
      };
    });

    return runDropboxSyncTick(h.deps).then(() => {
      expect(h.store.listCandidates).toHaveBeenCalledTimes(2);
      expect(h.store.recordDropboxPath).toHaveBeenCalledWith(
        8,
        "willow-bend-east-9/willow-bend-east-report-8.pdf",
      );
    });
  });

  it("does not re-attempt a report it already tried, even if the query keeps offering it", async () => {
    // BELT AND BRACES over the store's own exclusion, and not redundant. The
    // database excludes both shapes through `retry_after`, which `release` and
    // `claim` write and `listCandidates` filters on. That is SQL, and nothing
    // in this package executes a line of it, so nothing here could tell a
    // working exclusion from a deleted one. A tick that re-attempted the report
    // it just released would restore this card's starvation inside one tick.
    const h = makeHarness({
      candidates: [
        makeCandidate({ reportId: 7, behindSince: t(BASE) }),
        makeCandidate({ reportId: 8, projectId: 9, behindSince: t(BASE + 1) }),
      ],
      config: { maxAttemptsPerTick: 3 },
    });
    // Every read returns both reports, exactly as a database with a broken
    // exclusion would.
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      return false;
    });

    await runDropboxSyncTick(h.deps);

    expect(h.store.claim.mock.calls.map((call) => call[0])).toEqual([7, 8]);
  });
});

/**
 * What a tick REPORTS when the walk did work and then the queue emptied.
 *
 * Both of these were holes, found by mutation rather than by reading: reverting
 * either `??` to the bare literal it replaced left the whole file green. The
 * distinction is not cosmetic. `idle` means "nothing was behind" and `deferred`
 * means "nothing was settled enough", and a tick that released a report and
 * then found the queue drained satisfies neither. It is the poller's only
 * record of what the tick actually did.
 */
describe("a tick that did work before the queue emptied", () => {
  const twoReads = (h: Harness, second: SyncCandidate[]) => {
    let read = 0;
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      const candidates =
        read === 0
          ? [makeCandidate({ reportId: 7, behindSince: t(BASE) })]
          : second;
      read += 1;
      return { candidates, now: t(BASE + SYNC_QUIET_PERIOD_MS + 1) };
    });
    // Report 7 loses its render race, so the walk continues to a second read.
    h.store.readStoredPdfRender.mockImplementation(async () => {
      h.order.push("readStoredPdfRender");
      return {
        pdfRevision: 2,
        pdfLayoutVersion: STORED_LAYOUT,
        pdfProjectName: STORED_PROJECT_NAME,
      };
    });
  };

  it("reports what it did, not idle, when nothing is left behind", async () => {
    const h = makeHarness();
    twoReads(h, []);

    expect(await runDropboxSyncTick(h.deps)).toEqual({
      kind: "render-race",
      reportId: 7,
    });
    // Without this the assertion above is satisfied by a one-attempt tick that
    // never reached the fallback this test is named for.
    expect(h.store.listCandidates).toHaveBeenCalledTimes(2);
  });

  it("reports what it did, not deferred, when what is left is still mid-edit", async () => {
    const h = makeHarness();
    // Behind, but edited a moment ago, so inside the quiet period.
    twoReads(h, [
      makeCandidate({
        reportId: 8,
        projectId: 9,
        reportUpdatedAt: t(BASE + SYNC_QUIET_PERIOD_MS),
        behindSince: t(BASE + SYNC_QUIET_PERIOD_MS),
      }),
    ]);

    expect(await runDropboxSyncTick(h.deps)).toEqual({
      kind: "render-race",
      reportId: 7,
    });
    expect(h.store.listCandidates).toHaveBeenCalledTimes(2);
  });
});

/**
 * The two things the re-read broke, and neither was visible to any assertion.
 *
 * Both found by review rather than by the suite, and both are about the walk
 * measuring a population it narrowed itself: `release` and `claim` write
 * `retry_after` above the tick, so a later read of the same tick no longer
 * contains the reports this tick already touched.
 */
describe("what a later read of the same tick may be used for", () => {
  /**
   * A store whose reads SHRINK, the way the real one does.
   *
   * The default harness returns a static list, which is exactly why neither of
   * these regressions could be seen: the mechanism that creates the second,
   * smaller read is a database exclusion the suite never executes.
   */
  function shrinkingStore(h: Harness, reads: SyncCandidate[][]) {
    let read = 0;
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      const candidates = reads[Math.min(read, reads.length - 1)];
      read += 1;
      return { candidates, now: t(BASE + SYNC_QUIET_PERIOD_MS + 1) };
    });
  }

  it("does not announce a total quarantine on a population the walk itself narrowed", async () => {
    // THE FIXTURE HAS TO REALLY QUARANTINE SOMETHING, and the first version of
    // this test did not. It asserted that an error was not logged in a scenario
    // where nothing was ever quarantined, so it passed against the defect and
    // against the fix alike. Mutation caught it: restoring the bug left this
    // green. Quarantine is entered only by MAX_UNRECORDED_FAILURES consecutive
    // bookkeeping writes that the row refuses, so it has to be driven.
    const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503 from Dropbox", "transient");
      }),
    });
    h.store.recordTransientFailure.mockRejectedValue(
      new Error('invalid byte sequence for encoding "UTF8": 0x00'),
    );

    // Report 7 alone in the window, until it is given up on. One tick MORE
    // than the failure bound: the third failure is what quarantines it, and
    // the alarm cannot fire until a later read finds it already quarantined
    // with nothing else behind.
    for (let i = 0; i < MAX_UNRECORDED_FAILURES + 1; i += 1) {
      await runDropboxSyncTick(h.deps);
    }
    // The alarm is EXPECTED to have fired by now: at this point report 7 really
    // is the whole behind set and really is quarantined. Everything after this
    // line is about the alarm firing a second time for a bad reason.
    const legitimate = error.mock.calls.filter((call) =>
      String(call[1]).includes("has been quarantined"),
    ).length;
    expect(legitimate).toBe(1);

    // Now a healthy report 8 arrives beside the quarantined 7 and loses its
    // render race. The first read holds both, so the latch is armed again. The
    // second read holds only the quarantined 7, because report 8 was just
    // released and the store excludes a row inside its retry window.
    let read = 0;
    h.store.listCandidates.mockImplementation(async () => {
      h.order.push("listCandidates");
      const candidates =
        read === 0
          ? [
              makeCandidate({ reportId: 7, behindSince: t(BASE) }),
              makeCandidate({
                reportId: 8,
                projectId: 9,
                behindSince: t(BASE + 1),
              }),
            ]
          : [makeCandidate({ reportId: 7, behindSince: t(BASE) })];
      read += 1;
      return { candidates, now: t(BASE + SYNC_QUIET_PERIOD_MS + 1) };
    });
    h.store.readStoredPdfRender.mockImplementation(async () => {
      h.order.push("readStoredPdfRender");
      return {
        pdfRevision: 2,
        pdfLayoutVersion: STORED_LAYOUT,
        pdfProjectName: STORED_PROJECT_NAME,
      };
    });

    await runDropboxSyncTick(h.deps);

    // Report 8 is behind, is not quarantined, and goes out about a minute
    // later. Saying nothing behind will be delivered until the process
    // restarts would send an operator to restart a process that is working,
    // and because the first pass of every tick re-arms the latch it would say
    // it again every thirty seconds.
    expect(h.store.release).toHaveBeenCalledWith(8, RENDER_RACE_RETRY_MS);
    const afterwards = error.mock.calls.filter((call) =>
      String(call[1]).includes("has been quarantined"),
    ).length;
    expect(afterwards).toBe(legitimate);
  });

  it("anchors behind_since before every read, not only the first", async () => {
    // `dropbox-sync-store.ts` justifies clearing the anchor on success with the
    // sentence "the window where the row is behind with a null anchor closes
    // inside one tick, because markReportsBehind runs before listCandidates on
    // every pass". A walk that marked once and read three times made that false
    // for the second and third read, and the report that fell in the gap is
    // warned about as evidence of a broken marking statement.
    const h = makeHarness({
      candidates: [
        makeCandidate({ reportId: 7, behindSince: t(BASE) }),
        makeCandidate({ reportId: 8, projectId: 9, behindSince: t(BASE + 1) }),
      ],
      config: { maxAttemptsPerTick: 3 },
    });
    h.store.claim.mockImplementation(async () => {
      h.order.push("claim");
      return false;
    });

    await runDropboxSyncTick(h.deps);

    // ABSOLUTE FIRST, then the relation. Comparing two actuals is satisfied by
    // an implementation that hoisted BOTH statements back out of the loop: one
    // read, one mark, still in the right order. Two candidates against a bound
    // of three with every claim refused is exactly three reads.
    expect(h.store.listCandidates).toHaveBeenCalledTimes(3);
    expect(h.store.markReportsBehind.mock.calls.length).toBe(
      h.store.listCandidates.mock.calls.length,
    );
    // And in that order, every time: an anchor written after the read it was
    // meant to inform is an anchor a tick late.
    const marks = h.order.filter(
      (step) => step === "markReportsBehind" || step === "listCandidates",
    );
    expect(marks).toEqual(
      Array.from({ length: h.store.listCandidates.mock.calls.length }, () => [
        "markReportsBehind",
        "listCandidates",
      ]).flat(),
    );
  });
});
