import { describe, expect, it, vi } from "vitest";
import { DropboxRowError } from "./dropbox-client";
import { DropboxSyncError } from "./dropbox-sync-runner";
import {
  DEFAULT_RETENTION_DAYS,
  MAX_DELETES_PER_PASS,
  MAX_ROWS_READ_PER_PASS,
  MIN_ARMED_RETENTION_DAYS,
  PURGE_INTERVAL_MS,
  pathIsInsideVideoFolder,
  purgeArmed,
  purgeExpiredWalkthroughs,
  retentionDays,
  retentionIsUsableArmed,
  setWalkthroughPurger,
  walkthroughPurger,
  type ExpiredArchive,
  type PurgeDeps,
} from "./walkthrough-purge";
import type { WalkthroughArchiveDestination } from "./walkthrough-archive";

const VIDEO_FOLDER = "/Site Visit Videos";
const ROOT = '{".tag":"root","root":"3232789171"}';

const silentLog = { warn: () => {}, error: () => {}, info: () => {} };

/**
 * A row whose path is a shape `walkthroughRelativePath` ACTUALLY EMITS.
 *
 * It used to be `clip-<id>.mov`, which no generator in this product can
 * produce, and that was harmless only while the pass looked at the folder
 * alone. `isWalkthroughFilename` now asks what the row points AT, so a fixture
 * the archiver could not have written is a fixture the pass correctly refuses,
 * and every deletion test built on one would be asserting against a code path
 * production never reaches.
 *
 * Worth stating as a falsification test for whoever changes this next: if these
 * fixtures go back to arbitrary `.mov` names and the suite stays green, the
 * filename guard has quietly become an extension check.
 */
function row(
  id: number,
  name = `willow-bend-report-${id}-walkthrough`,
): ExpiredArchive {
  return {
    id,
    dropboxPath: `${VIDEO_FOLDER}/willow-bend-4/${name}.mov`,
    dropboxId: `id:file${id}`,
    dropboxRev: `rev${id}`,
    dropboxPathRoot: ROOT,
  };
}

function destination(
  videoFolder = VIDEO_FOLDER,
): WalkthroughArchiveDestination {
  return {
    videoFolder,
    upload: {
      ensureFolder: async () => {},
      uploadLargeFile: async () => ({
        sizeBytes: 1,
        id: "id:x",
        rev: "r",
        pathRoot: ROOT,
      }),
    },
  };
}

/**
 * A pass wired to fakes, armed unless told otherwise.
 *
 * `markPurged` answers true by default, meaning the row was stamped. The tests
 * that care about a lost mark override it, because a helper returning false by
 * accident would make every other test pass for the wrong reason.
 */
function deps(over: Partial<PurgeDeps> = {}): PurgeDeps & {
  deleteFile: ReturnType<typeof vi.fn>;
  markPurged: ReturnType<typeof vi.fn>;
} {
  // WRAPPED, NOT REPLACED. An earlier version of this helper attached the spies
  // after the spread, so a test that overrode `markPurged` got the default back
  // and two tests passed for the wrong reason. Wrapping whatever the test
  // supplied keeps the spy and the override both true.
  const deleteFile = vi.fn(
    over.purger?.deleteFile ?? (async () => "deleted" as const),
  );
  const markPurged = vi.fn(over.markPurged ?? (async () => true));
  const base: PurgeDeps = {
    destination: destination(),
    now: () => new Date("2026-08-31T12:00:00Z"),
    log: silentLog,
    selectExpired: async () => [],
    countUnfenced: async () => 0,
    ...over,
    env: over.env ?? { WALKTHROUGH_PURGE_DELETE: "true" },
    purger: {
      currentPathRoot: over.purger?.currentPathRoot ?? (async () => ROOT),
      deleteFile: deleteFile as unknown as PurgeDeps["purger"]["deleteFile"],
    },
    markPurged: markPurged as unknown as PurgeDeps["markPurged"],
  };
  return Object.assign(base, { deleteFile, markPurged }) as never;
}

describe("retentionDays", () => {
  /**
   * `Number()` accepts every one of the rejected spellings, and this repository
   * has already shipped a coercion bug of exactly that shape in query
   * validation. Here the cost of being loose is the client's footage, so the
   * table is the test rather than a single happy value.
   */
  it.each([
    ["365", 365],
    ["30", 30],
    ["1", 1],
    ["  90  ", 90],
    [undefined, DEFAULT_RETENTION_DAYS],
    ["", DEFAULT_RETENTION_DAYS],
    ["   ", DEFAULT_RETENTION_DAYS],
    ["0", DEFAULT_RETENTION_DAYS],
    ["-1", DEFAULT_RETENTION_DAYS],
    ["+30", DEFAULT_RETENTION_DAYS],
    ["1e2", DEFAULT_RETENTION_DAYS],
    ["0x10", DEFAULT_RETENTION_DAYS],
    ["3.5", DEFAULT_RETENTION_DAYS],
    ["Infinity", DEFAULT_RETENTION_DAYS],
    ["abc", DEFAULT_RETENTION_DAYS],
    ["30d", DEFAULT_RETENTION_DAYS],
  ])("reads %o as %i days", (raw, expected) => {
    const env = raw === undefined ? {} : { WALKTHROUGH_RETENTION_DAYS: raw };
    expect(retentionDays(env)).toBe(expected);
  });

  // A POSITIVE CONTROL on the table above. If the parser returned the default
  // unconditionally every row would still pass, because most rows expect it.
  it("returns a configured value that is not the default", () => {
    expect(retentionDays({ WALKTHROUGH_RETENTION_DAYS: "45" })).toBe(45);
    expect(retentionDays({ WALKTHROUGH_RETENTION_DAYS: "45" })).not.toBe(
      DEFAULT_RETENTION_DAYS,
    );
  });
});

describe("purgeArmed", () => {
  it.each([
    ["true", true],
    ["True", false],
    ["TRUE", false],
    ["false", false],
    ["0", false],
    ["1", false],
    ["yes", false],
    ["", false],
  ])("reads %o as %s", (raw, expected) => {
    expect(purgeArmed({ WALKTHROUGH_PURGE_DELETE: raw })).toBe(expected);
  });

  it("is disarmed when the variable is absent", () => {
    expect(purgeArmed({})).toBe(false);
  });
});

describe("pathIsInsideVideoFolder", () => {
  it("accepts a path the archiver would have written", () => {
    expect(
      pathIsInsideVideoFolder(VIDEO_FOLDER, `${VIDEO_FOLDER}/willow-4/a.mov`),
    ).toBe(true);
  });

  // Dropbox is case-insensitive and normalises to NFC, so neither difference is
  // a difference in folder. Both directions, because a comparison that
  // normalised only one side would pass one of these and fail the other.
  it("ignores case and unicode normalisation", () => {
    expect(
      pathIsInsideVideoFolder("/Réports Videos", "/réports videos/a/b.mov"),
    ).toBe(true);
    expect(
      pathIsInsideVideoFolder("/Réports Videos", "/Réports Videos/a/b.mov"),
    ).toBe(true);
  });

  /**
   * WHAT THIS BLOCK STILL PROVES, and what it stopped proving.
   *
   * It is a check on LOCATION: a sibling folder with a shared prefix, a
   * traversal, an empty segment. The prefix case is the one a bare `startsWith`
   * gets wrong and is the reason this is written on whole segments.
   *
   * It is NOT what keeps a report PDF unreachable any more, and the comment
   * here used to say it was. Once the walkthrough shares the reports folder on
   * purpose, a PDF inside that folder passes every case below. The `/Site
   * Visits/...` row survives only because it names a DIFFERENT folder from
   * `VIDEO_FOLDER`, which is a fact about these two literals rather than about
   * production. `isWalkthroughFilename` is what refuses a PDF now, and the case
   * that exercises it lives with the pass, where the two checks meet.
   */
  it.each([
    ["a sibling folder with a shared prefix", `${VIDEO_FOLDER}Archive/a.mov`],
    ["a wholly different folder", "/Site Visits/willow-4/report-7.pdf"],
    ["the folder itself with no leaf", VIDEO_FOLDER],
    ["a traversal out of the folder", `${VIDEO_FOLDER}/../Site Visits/a.pdf`],
    ["a traversal in the middle", `${VIDEO_FOLDER}/a/../../Site Visits/b.pdf`],
    ["an empty segment", `${VIDEO_FOLDER}//a.mov`],
    ["a bare current-directory segment", `${VIDEO_FOLDER}/./a.mov`],
  ])("refuses %s", (_why, path) => {
    expect(pathIsInsideVideoFolder(VIDEO_FOLDER, path)).toBe(false);
  });

  // An empty folder would make every path "inside" a root of nothing.
  it.each(["", "/", "///", "   "])("refuses the empty folder %o", (folder) => {
    expect(pathIsInsideVideoFolder(folder, "/anything/at/all.mov")).toBe(false);
  });
});

describe("the armed floor", () => {
  it("accepts the default and the floor itself", () => {
    expect(retentionIsUsableArmed(DEFAULT_RETENTION_DAYS)).toBe(true);
    expect(retentionIsUsableArmed(MIN_ARMED_RETENTION_DAYS)).toBe(true);
  });

  it("refuses one day below the floor", () => {
    expect(retentionIsUsableArmed(MIN_ARMED_RETENTION_DAYS - 1)).toBe(false);
    expect(retentionIsUsableArmed(1)).toBe(false);
  });

  /**
   * The floor exists because `1` is a valid positive integer and the realistic
   * typo for `365`. Armed, it must refuse and delete nothing; disarmed, it must
   * still rehearse, because that is the only way to exercise this without
   * waiting a year.
   */
  it("refuses to delete below the floor but still rehearses there", async () => {
    const rows = [row(1)];
    const armed = deps({
      env: {
        WALKTHROUGH_PURGE_DELETE: "true",
        WALKTHROUGH_RETENTION_DAYS: "1",
      },
      selectExpired: async () => rows,
    });
    const refused = await purgeExpiredWalkthroughs(armed);
    expect(armed.deleteFile).not.toHaveBeenCalled();
    expect(armed.markPurged).not.toHaveBeenCalled();
    expect(refused.deleted).toEqual([]);

    const disarmed = deps({
      env: { WALKTHROUGH_RETENTION_DAYS: "1" },
      selectExpired: async () => rows,
    });
    const rehearsed = await purgeExpiredWalkthroughs(disarmed);
    expect(disarmed.deleteFile).not.toHaveBeenCalled();
    expect(rehearsed.wouldDelete).toEqual([rows[0]!.dropboxPath]);
  });
});

describe("purgeExpiredWalkthroughs", () => {
  it("does nothing at all with no configured destination", async () => {
    const d = deps({ destination: null, selectExpired: async () => [row(1)] });
    const result = await purgeExpiredWalkthroughs(d);
    expect(d.deleteFile).not.toHaveBeenCalled();
    expect(result.deleted).toEqual([]);
  });

  /**
   * The cutoff is what separates a walkthrough that goes from one that stays,
   * so the query is asked for it rather than the result being trusted. Driving
   * `now` and reading the bound proves the arithmetic; asserting only that
   * something was deleted would pass for any cutoff at all.
   */
  it("asks for rows older than exactly the retention window", async () => {
    const seen: { cutoff: Date; root: string | null; limit: number }[] = [];
    await purgeExpiredWalkthroughs(
      deps({
        env: {
          WALKTHROUGH_PURGE_DELETE: "true",
          WALKTHROUGH_RETENTION_DAYS: "30",
        },
        now: () => new Date("2026-08-31T12:00:00Z"),
        selectExpired: async (cutoff, root, limit) => {
          seen.push({ cutoff, root, limit });
          return [];
        },
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cutoff.toISOString()).toBe("2026-08-01T12:00:00.000Z");
    expect(seen[0]!.root).toBe(ROOT);
    // The READ limit, which is deliberately far wider than the delete limit so
    // a refusal judged in JavaScript cannot fill the window.
    expect(seen[0]!.limit).toBe(MAX_ROWS_READ_PER_PASS);
    expect(MAX_ROWS_READ_PER_PASS).toBeGreaterThan(MAX_DELETES_PER_PASS);
  });

  /**
   * The namespace is resolved BEFORE any row is read, and it is passed to the
   * query rather than merely logged. A file id means nothing in another
   * namespace, and an `id:` delete there answers not_found, which this pass
   * heals by marking the row purged. Without the root reaching the query, a
   * changed root would mark the whole table purged with every file untouched.
   */
  it("resolves the namespace before it selects anything, and passes it down", async () => {
    const order: string[] = [];
    await purgeExpiredWalkthroughs(
      deps({
        purger: {
          currentPathRoot: async () => {
            order.push("resolve");
            return ROOT;
          },
          deleteFile: async () => "deleted",
        },
        selectExpired: async (_c, root) => {
          order.push(`select:${String(root)}`);
          return [];
        },
        countUnfenced: async (_c, root) => {
          order.push(`count:${String(root)}`);
          return 0;
        },
      }),
    );
    expect(order).toEqual(["resolve", `select:${ROOT}`, `count:${ROOT}`]);
  });

  it("reports rows that can never be purged", async () => {
    const result = await purgeExpiredWalkthroughs(
      deps({ countUnfenced: async () => 4 }),
    );
    expect(result.unfenced).toBe(4);
  });

  it("deletes by file id and revision, never by path", async () => {
    const d = deps({ selectExpired: async () => [row(7)] });
    const result = await purgeExpiredWalkthroughs(d);
    expect(d.deleteFile).toHaveBeenCalledTimes(1);
    const [fileId, rev] = d.deleteFile.mock.calls[0]!;
    expect(fileId).toBe("id:file7");
    expect(rev).toBe("rev7");
    // The path is reported, never sent. A delete addressed by path is the
    // defect this whole module is shaped around.
    expect(d.deleteFile.mock.calls[0]).not.toContain(row(7).dropboxPath);
    expect(result.deleted).toEqual([row(7).dropboxPath]);
  });

  /**
   * The revision is not optional. Without `parent_rev` a delete removes
   * whatever is at that id NOW, and `delete_v2` is recursive on a folder, which
   * a Dropbox id can name. The window excludes a row with a null revision in
   * SQL, so this asserts the value reaches the call rather than that a missing
   * one is tolerated.
   */
  it("always sends the recorded revision", async () => {
    const d = deps({ selectExpired: async () => [row(7)] });
    await purgeExpiredWalkthroughs(d);
    expect(d.deleteFile.mock.calls[0]![1]).toBe("rev7");
  });

  it("marks a row purged only after the delete succeeded", async () => {
    const order: string[] = [];
    const d = deps({
      purger: {
        currentPathRoot: async () => ROOT,
        deleteFile: async () => {
          order.push("delete");
          return "deleted";
        },
      },
      selectExpired: async () => [row(1)],
      markPurged: async () => {
        order.push("mark");
        return true;
      },
    });
    await purgeExpiredWalkthroughs(d);
    expect(order).toEqual(["delete", "mark"]);
  });

  it("treats an already-absent file as done", async () => {
    const d = deps({
      purger: {
        currentPathRoot: async () => ROOT,
        deleteFile: async () => "already-gone",
      },
      selectExpired: async () => [row(1)],
    });
    const result = await purgeExpiredWalkthroughs(d);
    expect(result.alreadyGone).toEqual([row(1).dropboxPath]);
    expect(result.deleted).toEqual([]);
    expect(d.markPurged).toHaveBeenCalledTimes(1);
  });

  /**
   * Zero rows changed means the row moved after this pass selected it, so a
   * delete happened that nothing now records. It must be counted rather than
   * ignored: there is no automatic repair and an operator has to know.
   */
  it("counts a mark that changed no row", async () => {
    const result = await purgeExpiredWalkthroughs(
      deps({
        selectExpired: async () => [row(1)],
        markPurged: async () => false,
      }),
    );
    expect(result.lostMarks).toBe(1);
    expect(result.deleted).toEqual([row(1).dropboxPath]);
  });

  describe("disarmed", () => {
    /**
     * THE REHEARSAL IS A LIST, NOT A BUDGET. `MAX_DELETES_PER_PASS` bounds work
     * against the client's account; printing a path is not work. Running
     * disarmed exists so somebody can read the list against the walkthroughs
     * they expect to still exist, and a list that silently stops at the delete
     * limit reads as complete when it is not.
     */
    /**
     * THE REHEARSAL LIST IS THE ARTIFACT SOMEBODY READS BEFORE ARMING A DELETE
     * AGAINST THE CLIENT'S ACCOUNT, so a malformed row appearing on it is worse
     * than a malformed row being deleted by mistake: it is what talks a person
     * into arming.
     *
     * A mutation battery changed `wouldDelete = ours.map(...)` to
     * `inside.map(...)` and every test survived, because every disarmed fixture
     * was entirely valid. This is the case that kills it: a report PDF must not
     * be printed as something the pass would remove.
     */
    it("keeps a malformed row off the list a human reads before arming", async () => {
      const pdf = `${VIDEO_FOLDER}/willow-bend-4/willow-bend-report-7.pdf`;
      const d = deps({
        env: {},
        selectExpired: async () => [row(1), { ...row(2), dropboxPath: pdf }],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.wouldDelete).toEqual([row(1).dropboxPath]);
      expect(result.wouldDelete).not.toContain(pdf);
      expect(result.malformed).toEqual([pdf]);
      expect(d.deleteFile).not.toHaveBeenCalled();
    });

    it("names every row it would take, past the delete limit", async () => {
      const many = Array.from({ length: MAX_DELETES_PER_PASS + 25 }, (_, i) =>
        row(i + 1, `willow-bend-report-${i}-walkthrough`),
      );
      const d = deps({ env: {}, selectExpired: async () => many });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.wouldDelete).toHaveLength(MAX_DELETES_PER_PASS + 25);
      expect(d.deleteFile).not.toHaveBeenCalled();
    });

    // The ARMED pass is still bounded, which is the half that touches the
    // client's account. Without this the change above could have removed the
    // cap entirely and no test would have noticed.
    it("still bounds how many an armed pass deletes", async () => {
      const many = Array.from({ length: MAX_DELETES_PER_PASS + 25 }, (_, i) =>
        row(i + 1, `willow-bend-report-${i}-walkthrough`),
      );
      const d = deps({ selectExpired: async () => many });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.deleted).toHaveLength(MAX_DELETES_PER_PASS);
      expect(d.deleteFile).toHaveBeenCalledTimes(MAX_DELETES_PER_PASS);
    });

    it("names what it would take and touches nothing", async () => {
      const d = deps({
        env: {},
        selectExpired: async () => [row(1), row(2)],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.armed).toBe(false);
      expect(result.wouldDelete).toEqual([
        row(1).dropboxPath,
        row(2).dropboxPath,
      ]);
      expect(result.deleted).toEqual([]);
      expect(d.deleteFile).not.toHaveBeenCalled();
      expect(d.markPurged).not.toHaveBeenCalled();
    });
  });

  describe("the folder moving", () => {
    /**
     * SOME rows outside the folder are bad ROWS, not a moved folder, and
     * stopping on the first one let a single corrupt row hold retention up for
     * ever. That is a worse wedge than the one the pass-level stop was added to
     * avoid, so they are skipped, counted and named, and the valid rows behind
     * them are still done in the same pass.
     */
    it("skips a stray row and still purges the valid ones", async () => {
      const d = deps({
        selectExpired: async () => [
          {
            ...row(1),
            dropboxPath:
              "/Old Videos/willow-bend-4/willow-bend-report-1-walkthrough.mov",
          },
          row(2),
          row(3),
        ],
      });
      const result = await purgeExpiredWalkthroughs(d);

      expect(result.folderMismatch).toBe(false);
      expect(result.strays).toEqual([
        "/Old Videos/willow-bend-4/willow-bend-report-1-walkthrough.mov",
      ]);
      expect(result.deleted).toEqual([row(2).dropboxPath, row(3).dropboxPath]);
      expect(d.deleteFile).toHaveBeenCalledTimes(2);
      // The stray is never stamped: nothing was deleted for it.
      expect(
        d.markPurged.mock.calls.map((call) => (call[0] as ExpiredArchive).id),
      ).toEqual([2, 3]);
    });

    /**
     * The read is deliberately far wider than the delete limit, so refusals
     * judged in JavaScript cannot fill the window and starve the rows behind
     * them. Asserted by driving more strays than the delete limit would allow
     * through, and watching valid rows still get their turn.
     */
    it("does not let strays consume the delete budget", async () => {
      const strays = Array.from({ length: 5 }, (_, i) => ({
        ...row(100 + i),
        dropboxPath: `/Old Videos/willow-bend-4/willow-bend-report-${i}-walkthrough.mov`,
      }));
      const d = deps({
        selectExpired: async () => [...strays, row(1), row(2)],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.strays).toHaveLength(5);
      expect(result.deleted).toEqual([row(1).dropboxPath, row(2).dropboxPath]);
    });

    /**
     * A PASS-LEVEL STOP, not a per-row skip, and the distinction is the whole
     * point. The pass reads a window ordered by age with a limit, so rows
     * skipped one at a time would fill that window on every tick for ever and
     * nothing behind them would ever run again.
     */
    /**
     * EVERY row outside the folder is a moved configuration, not N bad rows,
     * and the right response is to stop rather than to skip: whatever the new
     * folder is, nothing in this population belongs to it.
     */
    it("deletes nothing when every row sits outside the configured folder", async () => {
      const d = deps({
        selectExpired: async () => [
          {
            ...row(1),
            dropboxPath:
              "/Old Videos/willow-bend-4/willow-bend-report-1-walkthrough.mov",
          },
          {
            ...row(2),
            dropboxPath:
              "/Old Videos/willow-bend-4/willow-bend-report-2-walkthrough.mov",
          },
        ],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.folderMismatch).toBe(true);
      expect(d.deleteFile).not.toHaveBeenCalled();
      expect(d.markPurged).not.toHaveBeenCalled();
      expect(result.deleted).toEqual([]);
    });

    // An empty window is not a moved folder. Reporting one would fire the alarm
    // on every quiet pass, which is how an alarm stops being read.
    it("does not report a mismatch when there is nothing to purge", async () => {
      const result = await purgeExpiredWalkthroughs(
        deps({ selectExpired: async () => [] }),
      );
      expect(result.folderMismatch).toBe(false);
    });

    /**
     * A REPORT PDF IS NEVER DELETED, and this test is the acceptance criterion
     * for the guard that replaced the folder collision refusal.
     *
     * THE PDF IS INSIDE `VIDEO_FOLDER`, and that placement is the entire test.
     * An earlier version put it at `/Site Visits/...` while the configured
     * folder was `/Site Visit Videos`, so containment refused it before the
     * filename was ever consulted: the assertion passed, and would have gone on
     * passing after the containment check stopped excluding reports. Now that
     * the walkthrough shares the reports folder on purpose, the only placement
     * that exercises anything is the one production would actually produce.
     *
     * It lands in `malformed`, not `strays`. The row is exactly where it should
     * be and is the wrong thing; saying "outside the configured folder" about it
     * would send a reader to correct a dashboard value that is perfectly right.
     */
    it("never deletes a report PDF sitting in the same jobsite folder", async () => {
      const pdf = `${VIDEO_FOLDER}/willow-bend-4/willow-bend-report-7.pdf`;
      const d = deps({
        selectExpired: async () => [row(1), { ...row(2), dropboxPath: pdf }],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.malformed).toEqual([pdf]);
      expect(result.strays).toEqual([]);
      expect(result.folderMismatch).toBe(false);
      expect(d.deleteFile).toHaveBeenCalledTimes(1);
      expect(d.deleteFile.mock.calls[0]![0]).toBe(row(1).dropboxId);
    });

    /**
     * THE TWO REFUSALS ARE COUNTED APART, because they call for opposite fixes.
     * A stray means somebody moved the configured folder; a malformed row means
     * the row is wrong and the folder is fine. One pass can see both, and
     * folding either into the other would make the log lie about half of them.
     */
    it("tells a stray apart from a malformed row in one pass", async () => {
      const stray =
        "/Old Videos/willow-bend-4/willow-bend-report-3-walkthrough.mov";
      const malformed = `${VIDEO_FOLDER}/willow-bend-4/notes.txt`;
      const d = deps({
        selectExpired: async () => [
          row(1),
          { ...row(2), dropboxPath: stray },
          { ...row(3), dropboxPath: malformed },
        ],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.strays).toEqual([stray]);
      expect(result.malformed).toEqual([malformed]);
      expect(d.deleteFile).toHaveBeenCalledTimes(1);
      expect(d.deleteFile.mock.calls[0]![0]).toBe(row(1).dropboxId);
    });

    /**
     * A ROW THAT IS WRONG ON BOTH AXES IS COUNTED ONCE, AS MALFORMED, and this
     * pins which one wins because the answer is not obvious and the wrong
     * reading is dangerous.
     *
     * The filename test runs first, so a badly named row outside the folder
     * never reaches `strays`. That is deliberate: a stray is evidence the
     * configuration moved, and a row the archiver could not have written is no
     * evidence of anything about the folder. The cost of getting it backwards is
     * an operator told the configuration is fine when the folder really did
     * move, which is why the log line for this state claims nothing about it.
     */
    it("counts a row that is both misplaced and misnamed as malformed only", async () => {
      const both = "/Old Videos/willow-bend-4/notes.txt";
      const d = deps({
        selectExpired: async () => [row(1), { ...row(2), dropboxPath: both }],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.malformed).toEqual([both]);
      expect(result.strays).toEqual([]);
      expect(result.folderMismatch).toBe(false);
      expect(d.deleteFile).toHaveBeenCalledTimes(1);
    });

    /**
     * `folderMismatch` STAYS A STATEMENT ABOUT THE FOLDER. Every row here is
     * inside the configured folder and every one of them is corrupt, so the
     * configuration is not what moved. Deciding the mismatch after the filename
     * filter instead of before it would report that the folder had moved and
     * send somebody to edit a correct dashboard value.
     */
    it("does not call it a moved folder when every row is malformed but present", async () => {
      const d = deps({
        selectExpired: async () => [
          { ...row(1), dropboxPath: `${VIDEO_FOLDER}/willow-bend-4/a.txt` },
          { ...row(2), dropboxPath: `${VIDEO_FOLDER}/willow-bend-4/b.pdf` },
        ],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.folderMismatch).toBe(false);
      expect(result.malformed).toHaveLength(2);
      expect(d.deleteFile).not.toHaveBeenCalled();
    });

    // A POSITIVE CONTROL: the same shape, in the folder, does get deleted. A
    // containment check that refused everything would pass every test above.
    it("proceeds when every row is inside the folder", async () => {
      const d = deps({ selectExpired: async () => [row(1), row(2)] });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.folderMismatch).toBe(false);
      expect(d.deleteFile).toHaveBeenCalledTimes(2);
    });
  });

  describe("failures", () => {
    /**
     * A ROW'S OWN REFUSAL MUST NOT WEDGE THE QUEUE. The window is ordered by
     * age, so stopping on row 2 leaves rows 3 to 5 unreachable on this tick and
     * on every tick after it, for ever, because the same row comes back first.
     * `classifyDropboxFailure` answers transient for everything, so nothing but
     * this distinction keeps the pass alive.
     */
    it("continues past a row Dropbox refused for its own reason", async () => {
      const attempted: string[] = [];
      const d = deps({
        purger: {
          currentPathRoot: async () => ROOT,
          deleteFile: async (fileId: string) => {
            attempted.push(fileId);
            if (fileId === "id:file2") {
              throw new DropboxRowError("path_lookup/not_folder");
            }
            return "deleted";
          },
        },
        selectExpired: async () => [row(1), row(2), row(3), row(4), row(5)],
      });
      const result = await purgeExpiredWalkthroughs(d);

      expect(attempted).toEqual([
        "id:file1",
        "id:file2",
        "id:file3",
        "id:file4",
        "id:file5",
      ]);
      expect(result.rowFailures).toEqual([row(2).dropboxPath]);
      expect(result.deleted).toHaveLength(4);
      expect(result.stoppedEarly).toBe(false);
      // The refused row is NOT stamped, so a later pass can try it again.
      expect(
        d.markPurged.mock.calls.map((call) => (call[0] as ExpiredArchive).id),
      ).toEqual([1, 3, 4, 5]);
    });

    /**
     * An ACCOUNT-WIDE failure does stop, and the difference from the test above
     * is the whole reason `deleteFile` classifies. Burning the rest of the
     * window against a rate limit costs the calls that this integration's only
     * real failure mode is made of.
     */
    it("ends the pass on a failure that is not about one row", async () => {
      const attempted: string[] = [];
      const d = deps({
        purger: {
          currentPathRoot: async () => ROOT,
          deleteFile: async (fileId: string) => {
            attempted.push(fileId);
            if (fileId === "id:file2") {
              throw new DropboxSyncError(
                "Dropbox 429: too_many_requests",
                "transient",
              );
            }
            return "deleted";
          },
        },
        selectExpired: async () => [row(1), row(2), row(3), row(4), row(5)],
      });
      const result = await purgeExpiredWalkthroughs(d);

      expect(attempted).toEqual(["id:file1", "id:file2"]);
      expect(result.stoppedEarly).toBe(true);
      expect(result.deleted).toEqual([row(1).dropboxPath]);
      expect(
        d.markPurged.mock.calls.map((call) => (call[0] as ExpiredArchive).id),
      ).toEqual([1]);
    });
  });

  describe("the deadline", () => {
    /**
     * A DEADLINE PER DELETE, not one budget for the pass. An earlier version
     * built one signal outside the loop, so the constant documented as "how
     * long one delete may take" was really the whole pass's budget: a few slow
     * successes exhausted it and the next row aborted instantly.
     *
     * Driven with THREE rows each taking most of the deadline. Under one shared
     * signal the third would abort; under a signal each, all three finish. A
     * single-row test cannot tell the two apart, which is why the earlier one
     * did not.
     */
    it("gives every delete its own deadline", async () => {
      const d = deps({
        deadlineMs: 60,
        purger: {
          currentPathRoot: async () => ROOT,
          deleteFile: async (
            _id: string,
            _rev: string,
            signal: AbortSignal,
          ) => {
            await new Promise((resolve, reject) => {
              signal.addEventListener("abort", () =>
                reject(signal.reason as Error),
              );
              setTimeout(resolve, 40);
            });
            return "deleted";
          },
        },
        selectExpired: async () => [row(1), row(2), row(3)],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.stoppedEarly).toBe(false);
      expect(result.deleted).toHaveLength(3);
    });

    /**
     * THE BOUND IS DRIVEN, not inspected. Asserting the argument is an
     * AbortSignal that is not yet aborted is true of a fresh controller that
     * will never fire, which is exactly the mutation a battery substitutes.
     */
    it("abandons a delete that outlives the deadline", async () => {
      const d = deps({
        deadlineMs: 5,
        purger: {
          currentPathRoot: async () => ROOT,
          deleteFile: async (
            _id: string,
            _rev: string | undefined,
            signal: AbortSignal,
          ) => {
            await new Promise((resolve, reject) => {
              signal.addEventListener("abort", () =>
                reject(signal.reason as Error),
              );
              setTimeout(resolve, 5_000);
            });
            return "deleted";
          },
        },
        selectExpired: async () => [row(1)],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.stoppedEarly).toBe(true);
      expect(result.deleted).toEqual([]);
      expect(d.markPurged).not.toHaveBeenCalled();
    });
  });
});

describe("the namespace lookup failing", () => {
  /**
   * A Dropbox failure is an outcome wherever it happens. Leaving this call
   * outside the try made a 429 here a FAULT and a 429 one line later an
   * OUTCOME, which is a difference of position rather than of cause, and the
   * boot wrapper reports a fault in the shape it uses for a bug in this pass.
   */
  it("reports a Dropbox failure resolving the namespace as an outcome", async () => {
    const d = deps({
      purger: {
        currentPathRoot: async () => {
          throw new DropboxSyncError("Dropbox 429", "transient");
        },
        deleteFile: async () => "deleted",
      },
      selectExpired: async () => [row(1)],
    });
    const result = await purgeExpiredWalkthroughs(d);
    expect(result.stoppedEarly).toBe(true);
    expect(result.deleted).toEqual([]);
    // Nothing was read, so nothing can be reported as unreachable either.
    expect(d.deleteFile).not.toHaveBeenCalled();
  });

  it("reports the deadline firing there as an outcome too", async () => {
    const d = deps({
      deadlineMs: 5,
      purger: {
        currentPathRoot: async (signal: AbortSignal) => {
          await new Promise((resolve, reject) => {
            signal.addEventListener("abort", () =>
              reject(signal.reason as Error),
            );
            setTimeout(resolve, 5_000);
          });
          return ROOT;
        },
        deleteFile: async () => "deleted",
      },
      selectExpired: async () => [row(1)],
    });
    const result = await purgeExpiredWalkthroughs(d);
    expect(result.stoppedEarly).toBe(true);
  });

  // A POSITIVE CONTROL: a fault there is still a fault. Without it, wrapping
  // the call in a catch that swallowed everything would pass both tests above.
  it("still lets a programming error there out", async () => {
    const d = deps({
      purger: {
        currentPathRoot: async () => {
          throw new TypeError("cannot read properties of undefined");
        },
        deleteFile: async () => "deleted",
      },
    });
    await expect(purgeExpiredWalkthroughs(d)).rejects.toThrow(TypeError);
  });
});

describe("a fault, as opposed to an outcome", () => {
  /**
   * The pass reports Dropbox failures and the deadline as outcomes, and lets
   * anything else out to the boot wrapper. A `TypeError` reported as "could not
   * reach Dropbox" is the swallowing this module's docblock says it does not
   * do, and it would look identical to a healthy pass that found nothing.
   */
  it("lets a programming error out rather than reporting it as a Dropbox failure", async () => {
    const d = deps({
      purger: {
        currentPathRoot: async () => ROOT,
        deleteFile: async () => {
          throw new TypeError("cannot read properties of undefined");
        },
      },
      selectExpired: async () => [row(1)],
    });
    await expect(purgeExpiredWalkthroughs(d)).rejects.toThrow(TypeError);
  });

  // A POSITIVE CONTROL: a Dropbox failure in the same position is still an
  // outcome. Without it, a pass that rethrew everything would pass the above.
  it("still reports a Dropbox failure as an outcome", async () => {
    const d = deps({
      purger: {
        currentPathRoot: async () => ROOT,
        deleteFile: async () => {
          throw new DropboxSyncError("Dropbox 503", "transient");
        },
      },
      selectExpired: async () => [row(1)],
    });
    const result = await purgeExpiredWalkthroughs(d);
    expect(result.stoppedEarly).toBe(true);
  });
});

describe("a rejected retention value", () => {
  /**
   * Falling back silently turns `30d`, a plausible typo, into a one-year purge
   * that finds nothing and reports a clean pass. The fallback is right; being
   * quiet about it is not.
   */
  it("says so rather than quietly using the default", async () => {
    const errors: string[] = [];
    await purgeExpiredWalkthroughs(
      deps({
        env: { WALKTHROUGH_RETENTION_DAYS: "30d" },
        log: {
          ...silentLog,
          error: ((_fields: unknown, msg: string) => {
            errors.push(msg);
          }) as unknown as typeof silentLog.error,
        },
      }),
    );
    expect(errors.join(" ")).toContain("WALKTHROUGH_RETENTION_DAYS");
  });

  it("says nothing when the value is usable", async () => {
    const errors: string[] = [];
    await purgeExpiredWalkthroughs(
      deps({
        env: { WALKTHROUGH_RETENTION_DAYS: "90" },
        log: {
          ...silentLog,
          error: ((_fields: unknown, msg: string) => {
            errors.push(msg);
          }) as unknown as typeof silentLog.error,
        },
      }),
    );
    expect(errors).toEqual([]);
  });
});

describe("the registered purger", () => {
  /**
   * A POSITIVE CONTROL IN BOTH DIRECTIONS, the same shape the archive's own
   * running signal uses. A registration that silently did nothing would leave
   * `runWalkthroughPurge` returning an idle pass for ever, and every test in
   * this file would still be green because they all inject their own.
   */
  it("answers null until set, and the client after", () => {
    setWalkthroughPurger(null);
    expect(walkthroughPurger()).toBeNull();
    const client = {
      currentPathRoot: async () => null,
      deleteFile: async () => "deleted" as const,
    };
    setWalkthroughPurger(client);
    expect(walkthroughPurger()).toBe(client);
    setWalkthroughPurger(null);
    expect(walkthroughPurger()).toBeNull();
  });
});

describe("the constants", () => {
  // The production values, asserted where the injected ones cannot vouch for
  // them. A deadline proven by a 5ms injection says nothing about 30 seconds.
  it("are the values production runs with", () => {
    expect(PURGE_INTERVAL_MS).toBe(6 * 60 * 60 * 1000);
    expect(DEFAULT_RETENTION_DAYS).toBe(365);
    expect(MIN_ARMED_RETENTION_DAYS).toBe(30);
  });
});
