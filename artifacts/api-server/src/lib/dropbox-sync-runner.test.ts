import { describe, it, expect, vi } from "vitest";
import {
  runDropboxSyncTick,
  startDropboxSyncPoller,
  dropboxPdfPath,
  transientBackoffMs,
  DropboxSyncError,
  SYNC_CANDIDATE_WINDOW,
  type DropboxSyncDeps,
} from "./dropbox-sync-runner";
import {
  SYNC_QUIET_PERIOD_MS,
  SYNC_CEILING_MS,
} from "./dropbox-sync-eligibility";
import type { DropboxSyncStore, SyncCandidate } from "./dropbox-sync-store";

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
 * What this file CANNOT prove, stated so nobody reads more into a green run than
 * is there: the SQL in `dropbox-sync-store.ts`. The marking statement, the epoch
 * filter and the claim's exclusion are executed only in the PGlite QA run, which
 * is part of this card for exactly that reason.
 */

const BASE = 1_000_000_000_000;
const t = (ms: number) => new Date(ms);

function makeCandidate(over: Partial<SyncCandidate> = {}): SyncCandidate {
  return {
    reportId: 7,
    reportRevision: 3,
    reportUpdatedAt: t(BASE),
    behindSince: t(BASE),
    dropboxPath: null,
    projectName: "Willow Bend",
    permanentFailures: 0,
    transientFailures: 0,
    ...over,
  };
}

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
    claimed?: boolean;
    renderInFlight?: boolean;
    localPath?: string | null;
    sizeBytes?: number;
    uploadPdf?: ReturnType<typeof vi.fn>;
    ensureFolder?: ReturnType<typeof vi.fn>;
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
    listCandidates: vi.fn(async () => {
      order.push("listCandidates");
      return {
        candidates: options.candidates ?? [makeCandidate()],
        now: options.now ?? t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      };
    }),
    claim: track("claim", options.claimed ?? true),
    readPdfRevision: track(
      "readPdfRevision",
      options.pdfRevision === undefined ? 3 : options.pdfRevision,
    ),
    recordDropboxPath: track("recordDropboxPath", undefined),
    recordSuccess: track("recordSuccess", undefined),
    recordPermanentFailure: track("recordPermanentFailure", undefined),
    deadLetter: track("deadLetter", undefined),
    recordTransientFailure: track("recordTransientFailure", undefined),
    release: track("release", undefined),
  } as unknown as Harness["store"];

  const uploader = {
    ensureFolder: options.ensureFolder ?? track("ensureFolder", undefined),
    uploadPdf: options.uploadPdf ?? track("uploadPdf", undefined),
  };

  const ensureFreshPdf = vi.fn(async () => {
    order.push("ensureFreshPdf");
    return options.localPath === undefined
      ? "/var/data/pdfs/report-7.pdf"
      : options.localPath;
  });

  const deps: DropboxSyncDeps = {
    store: store as unknown as DropboxSyncStore,
    uploader,
    ensureFreshPdf,
    isRenderInFlight: () => options.renderInFlight ?? false,
    pdfSizeBytes: async () => options.sizeBytes ?? 40_000,
    config: {
      rootFolder: "/TME - Houston Sales Folder/_Site Visits",
      syncEpoch: t(0),
    },
  };

  return { deps, store, uploader, ensureFreshPdf, order };
}

describe("dropboxPdfPath", () => {
  it("puts the jobsite in the folder AND in the filename", () => {
    // The filename matters as much as the folder. On disk nobody opens
    // /var/data, so a path of serial numbers costs nothing. In Dropbox the path
    // IS the artefact and a general contractor reads it.
    expect(
      dropboxPdfPath(
        "/TME - Houston Sales Folder/_Site Visits",
        7,
        "Willow Bend",
      ),
    ).toBe(
      "/TME - Houston Sales Folder/_Site Visits/willow-bend/willow-bend-report-7.pdf",
    );
  });

  it("falls back to the report id when nothing survives slugification", () => {
    // slugifyProjectName returns "" here, and its own doc comment says callers
    // must handle that. Interpolating it directly would produce a path with an
    // empty segment, which Dropbox would either reject or file somewhere nobody
    // expects.
    const path = dropboxPdfPath("/_Site Visits", 7, "現場");

    expect(path).toBe("/_Site Visits/report-7/report-7.pdf");
    expect(path).not.toContain("//");
  });

  it("collapses three spellings of one jobsite into one folder", () => {
    const folders = ["Willow Bend", "willow bend", "Willow-Bend"].map((name) =>
      dropboxPdfPath("/_Site Visits", 1, name).split("/").at(-2),
    );

    expect(new Set(folders).size).toBe(1);
  });

  it("gives two reports for one jobsite two filenames in one folder", () => {
    // The whole reason the id is in the filename. Without it the second report
    // for a jobsite silently overwrites the first in the client's folder.
    const first = dropboxPdfPath("/_Site Visits", 1, "Willow Bend");
    const second = dropboxPdfPath("/_Site Visits", 2, "Willow Bend");

    expect(first).not.toBe(second);
    expect(first.split("/").at(-2)).toBe(second.split("/").at(-2));
  });

  it("normalises a root folder however it was typed into the dashboard", () => {
    const expected = "/_Site Visits/willow-bend/willow-bend-report-1.pdf";

    for (const root of ["_Site Visits", "/_Site Visits", "/_Site Visits/"]) {
      expect(dropboxPdfPath(root, 1, "Willow Bend")).toBe(expected);
    }
  });
});

describe("transientBackoffMs", () => {
  it("waits longer than the tick even on the first failure", () => {
    // A backoff below the tick interval is not a backoff; the report would be
    // retried on the very next pass.
    expect(transientBackoffMs(0)).toBeGreaterThan(30_000);
  });

  it("doubles", () => {
    expect(transientBackoffMs(1)).toBe(transientBackoffMs(0) * 2);
    expect(transientBackoffMs(2)).toBe(transientBackoffMs(0) * 4);
  });

  it("stops at a ceiling instead of growing without bound", () => {
    // A curve with no ceiling means an outage that lasted a day leaves every
    // report waiting days after Dropbox came back.
    expect(transientBackoffMs(50)).toBe(transientBackoffMs(500));
    expect(transientBackoffMs(500)).toBeLessThanOrEqual(30 * 60_000);
    expect(Number.isFinite(transientBackoffMs(1000))).toBe(true);
  });
});

describe("runDropboxSyncTick", () => {
  it("yields the moment a person's render is in flight, before touching the database", async () => {
    // The assertion that matters is the second one. Returning the right label
    // while still running the marking statement would defeat the point: this
    // exists so a PM's download never queues behind a push nobody is waiting on.
    const h = makeHarness({ renderInFlight: true });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "render-busy" });
    expect(h.order).toEqual([]);
  });

  it("anchors behind_since before it reads candidates, not after", async () => {
    // Reversed, a report going behind between the two statements is read with a
    // null anchor, and a null anchor is a report the ceiling can never rescue.
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    // Both assertions, and the first is not decoration. indexOf returns -1 for
    // a step that never ran, and -1 is less than every real index, so the
    // ordering assertion on its own passes for an implementation that deleted
    // the marking statement entirely. Caught by mutation testing.
    expect(h.order).toContain("markReportsBehind");
    expect(h.order.indexOf("markReportsBehind")).toBeLessThan(
      h.order.indexOf("listCandidates"),
    );
  });

  it("reports idle with nothing behind", async () => {
    const h = makeHarness({ candidates: [] });

    expect(await runDropboxSyncTick(h.deps)).toEqual({ kind: "idle" });
    expect(h.store.claim).not.toHaveBeenCalled();
  });

  /**
   * The starvation bug that an earlier design had, and the reason the store
   * selects a window instead of claiming the single oldest row.
   *
   * A report somebody is still editing stays the oldest-behind for as long as
   * they keep working. Claim-then-check would claim it, find it ineligible,
   * release it, and do that on every tick for ever, while a settled report right
   * behind it in the queue is never once looked at.
   */
  it("takes the first ELIGIBLE candidate, not the first candidate", async () => {
    const now = t(BASE + 200_000);
    const stillBeingEdited = makeCandidate({
      reportId: 1,
      behindSince: t(BASE), // oldest, so it sorts first
      reportUpdatedAt: t(BASE + 190_000), // edited 10 seconds ago
    });
    const settled = makeCandidate({
      reportId: 2,
      behindSince: t(BASE + 1_000),
      reportUpdatedAt: t(BASE), // untouched for 200 seconds
    });
    const h = makeHarness({ candidates: [stillBeingEdited, settled], now });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 2, syncedRevision: 3 });
    expect(h.store.claim).toHaveBeenCalledTimes(1);
    expect(h.store.claim).toHaveBeenCalledWith(2, expect.any(Number));
  });

  it("claims nothing at all when every candidate is mid-edit", async () => {
    const now = t(BASE + 60_000);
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
  });

  it("says out loud when the candidate window is full and nothing is eligible", async () => {
    // A bounded window is a silent cap unless something says so: a settled
    // report just outside it is waiting on other people's typing, and nothing
    // else in the system would ever mention that.
    const now = t(BASE + 60_000);
    const candidates = Array.from({ length: SYNC_CANDIDATE_WINDOW }, (_, i) =>
      makeCandidate({ reportId: i + 1, reportUpdatedAt: t(BASE + 59_000) }),
    );
    const h = makeHarness({ candidates, now });
    const { logger } = await import("./logger");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);

    await runDropboxSyncTick(h.deps);

    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("does no work when another worker already holds the lease", async () => {
    const h = makeHarness({ claimed: false });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "raced", reportId: 7 });
    expect(h.ensureFreshPdf).not.toHaveBeenCalled();
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
  });

  it("renders, uploads and records the revision that was actually on disk", async () => {
    const h = makeHarness();

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 3 });
    expect(h.uploader.uploadPdf).toHaveBeenCalledWith(
      "/TME - Houston Sales Folder/_Site Visits/willow-bend/willow-bend-report-7.pdf",
      "/var/data/pdfs/report-7.pdf",
    );
    expect(h.store.recordSuccess).toHaveBeenCalledWith(7, 3);
  });

  it("records the path when it computes it, before the folder exists", async () => {
    // A failure between creating the folder and recording the path would
    // otherwise recompute next time, from a project name that may have been
    // edited in between, and the report would end up in two folders.
    const h = makeHarness();

    await runDropboxSyncTick(h.deps);

    expect(h.order.indexOf("recordDropboxPath")).toBeLessThan(
      h.order.indexOf("ensureFolder"),
    );
  });

  /**
   * The worst finding of the second review round.
   *
   * `walkthrough_date` is part of the filename AND is PATCHable. Recomputing the
   * path on every sync means a PM correcting the date writes a SECOND PDF and
   * leaves the first, so the client's folder holds two files for one report with
   * nothing saying which is current. Freezing the path is the fix, and this is
   * the assertion that the freeze is actually honoured.
   */
  it("reuses a frozen path and never computes a second one", async () => {
    const frozen = "/_Site Visits/willow-bnd/willow-bnd-report-7.pdf";
    const h = makeHarness({
      candidates: [
        makeCandidate({ dropboxPath: frozen, projectName: "Willow Bend" }),
      ],
    });

    await runDropboxSyncTick(h.deps);

    expect(h.uploader.uploadPdf).toHaveBeenCalledWith(
      frozen,
      expect.any(String),
    );
    expect(h.store.recordDropboxPath).not.toHaveBeenCalled();
  });

  /**
   * `ensureFreshPdf` returns the STALE file rather than failing when it loses
   * three render races in a row. Uploading that would put an old document in the
   * client's folder labelled as the current one, which is the only outcome worse
   * than not uploading at all.
   */
  it("refuses to upload a PDF older than the report, and charges nobody for it", async () => {
    const h = makeHarness({
      candidates: [makeCandidate({ reportRevision: 5 })],
      pdfRevision: 4,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "render-race", reportId: 7 });
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
    expect(h.store.recordSuccess).not.toHaveBeenCalled();
    // A popular report is not a failing one. Either counter moving here would
    // eventually dead-letter a report whose only problem is being downloaded.
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
    expect(h.store.recordTransientFailure).not.toHaveBeenCalled();
    expect(h.store.release).toHaveBeenCalledWith(7, expect.any(Date));
  });

  it("uploads happily when the file on disk is NEWER than the report it picked up", async () => {
    // A concurrent download rendered a newer revision mid-tick. The bytes are
    // strictly better than what was asked for, and recording the higher number
    // is what stops the sweeper immediately picking the report up again.
    const h = makeHarness({
      candidates: [makeCandidate({ reportRevision: 3 })],
      pdfRevision: 4,
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "synced", reportId: 7, syncedRevision: 4 });
    expect(h.store.recordSuccess).toHaveBeenCalledWith(7, 4);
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
    expect(h.uploader.uploadPdf).not.toHaveBeenCalled();
  });

  it("dead-letters an oversized PDF immediately instead of retrying it", async () => {
    // "Immediately" is load-bearing and this test used to lie about it. It
    // asserted recordPermanentFailure, which INCREMENTS, so the report would
    // have been re-rendered and re-rejected on five successive ticks before
    // reaching the same answer. Retrying cannot make a file smaller, and four
    // extra pdfkit runs on the event loop are four a PM's download waits behind.
    // Found by the outside voice, which is the seventh instance on this repo of
    // a test name promising what its assertions never checked.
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
    // The incrementing path would take five ticks to get here.
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
  });

  it("still uses the counting path for a fault that might not recur", async () => {
    // The two are not interchangeable. A path Dropbox rejected could be a
    // transient server-side quirk as easily as a real problem with the name, so
    // it earns the retry budget. A file over the size ceiling cannot be either.
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("malformed path", "permanent");
      }),
    });

    await runDropboxSyncTick(h.deps);

    expect(h.store.recordPermanentFailure).toHaveBeenCalled();
    expect(h.store.deadLetter).not.toHaveBeenCalled();
  });

  /**
   * The reason there are two counters rather than one.
   *
   * A Dropbox outage, an expired app secret or a wrong path-root does not
   * dead-letter one report, it dead-letters the entire population, one per tick,
   * silently, with no success available anywhere to reset anything. Recovery
   * would then be a table-wide SQL update.
   */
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
    expect(h.store.recordTransientFailure).toHaveBeenCalled();
  });

  it("does count a fault that is a property of this report", async () => {
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("malformed path", "permanent");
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
      "malformed path",
    );
  });

  it("treats an unrecognised throw as transient", async () => {
    // The safe direction. Guessing transient costs a retry; guessing permanent
    // dead-letters a client deliverable, and until card 86bb8k2f8 ships the only
    // way back is SQL.
    const h = makeHarness({
      uploadPdf: vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result.kind).toBe("failed");
    expect(h.store.recordTransientFailure).toHaveBeenCalled();
    expect(h.store.recordPermanentFailure).not.toHaveBeenCalled();
  });

  it("backs off further for a report that has already been failing", async () => {
    const fresh = makeHarness({
      candidates: [makeCandidate({ transientFailures: 0 })],
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503", "transient");
      }),
    });
    const struggling = makeHarness({
      candidates: [makeCandidate({ transientFailures: 3 })],
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("503", "transient");
      }),
    });

    await runDropboxSyncTick(fresh.deps);
    await runDropboxSyncTick(struggling.deps);

    const freshWait = fresh.store.recordTransientFailure.mock
      .calls[0][2] as Date;
    const strugglingWait = struggling.store.recordTransientFailure.mock
      .calls[0][2] as Date;

    expect(strugglingWait.getTime()).toBeGreaterThan(freshWait.getTime());
  });

  it("honours a rate limit's own Retry-After over the curve", async () => {
    // A 429 tells you when to come back. Using the curve instead is how a rate
    // limit becomes a rate limit that never clears.
    const now = t(BASE + SYNC_QUIET_PERIOD_MS + 1);
    const h = makeHarness({
      now,
      // A high prior count, so the curve would ask for far longer than the 429
      // does. Without that the assertion would pass for an implementation that
      // ignores retryAfterMs entirely.
      candidates: [makeCandidate({ transientFailures: 10 })],
      uploadPdf: vi.fn(async () => {
        throw new DropboxSyncError("429", "transient", 5_000);
      }),
    });

    await runDropboxSyncTick(h.deps);

    const wait = h.store.recordTransientFailure.mock.calls[0][2] as Date;
    expect(wait.getTime()).toBe(now.getTime() + 5_000);
    expect(transientBackoffMs(10)).toBeGreaterThan(5_000);
  });

  it("measures the quiet period against the database clock, not the process clock", async () => {
    // Every timestamp in play was written by Postgres. Measuring them against
    // Date.now() folds container clock skew straight into a two minute window,
    // and the failure mode is a report that syncs early or never with nothing
    // in the logs to explain it.
    //
    // The database clock here is far in the past relative to the process clock,
    // and says the report is still being edited. An implementation using
    // Date.now() would find the quiet period long elapsed and sync it.
    const dbNow = t(BASE + 30_000);
    const h = makeHarness({
      now: dbNow,
      candidates: [makeCandidate({ reportUpdatedAt: t(BASE + 29_000) })],
    });

    const result = await runDropboxSyncTick(h.deps);

    expect(result).toEqual({ kind: "deferred", candidates: 1 });
  });

  it("delivers a report that is edited continuously past the ceiling", async () => {
    // The starvation case three designs got wrong. The PM has never stopped for
    // the quiet period, so only the ceiling can release this.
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
});

describe("startDropboxSyncPoller", () => {
  it("never runs two ticks at once", async () => {
    // Real timers and a real slow tick. Fake timers freeze the promise the guard
    // is waiting on, so the test would time out rather than fail.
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
    // Ten intervals' worth of wall clock while the first tick is still stuck.
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(started).toBe(1);

    release();
    stop();
  });

  it("keeps ticking after a tick throws", async () => {
    // runDropboxSyncTick handles per-report failures itself, so reaching the
    // catch means the loop broke. An unhandled rejection here would take the
    // process down and every request being served with it.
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
