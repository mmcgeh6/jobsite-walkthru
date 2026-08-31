import { describe, expect, it, vi } from "vitest";
import { DropboxRowError } from "./dropbox-client";
import { DropboxSyncError } from "./dropbox-sync-runner";
import {
  DEFAULT_RETENTION_DAYS,
  MAX_DELETES_PER_PASS,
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

function row(id: number, name = `clip-${id}`): ExpiredArchive {
  return {
    id,
    dropboxPath: `${VIDEO_FOLDER}/willow-bend-4/${name}.mov`,
    dropboxId: `id:file${id}`,
    dropboxRev: `rev${id}`,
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

  // THE ACCEPTANCE CRITERION. A report PDF must be unreachable, and the sibling
  // case is the one a bare `startsWith` gets wrong.
  it.each([
    ["a sibling folder with a shared prefix", `${VIDEO_FOLDER}Archive/a.mov`],
    ["the reports folder", "/Site Visits/willow-4/report-7.pdf"],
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
    expect(seen[0]!.limit).toBe(MAX_DELETES_PER_PASS);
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

  it("sends no revision when the row has none", async () => {
    const d = deps({
      selectExpired: async () => [{ ...row(7), dropboxRev: null }],
    });
    await purgeExpiredWalkthroughs(d);
    expect(d.deleteFile.mock.calls[0]![1]).toBeUndefined();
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
     * A PASS-LEVEL STOP, not a per-row skip, and the distinction is the whole
     * point. The pass reads a window ordered by age with a limit, so rows
     * skipped one at a time would fill that window on every tick for ever and
     * nothing behind them would ever run again.
     */
    it("deletes nothing when a row sits outside the configured folder", async () => {
      const d = deps({
        selectExpired: async () => [
          { ...row(1), dropboxPath: "/Old Videos/willow-4/a.mov" },
          row(2),
          row(3),
        ],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.folderMismatch).toBe(true);
      expect(d.deleteFile).not.toHaveBeenCalled();
      expect(d.markPurged).not.toHaveBeenCalled();
      expect(result.deleted).toEqual([]);
    });

    // The stray need not be first. A check that only looked at the head of the
    // window would delete every row before it.
    it("stops even when the stray row is not the oldest", async () => {
      const d = deps({
        selectExpired: async () => [
          row(1),
          { ...row(2), dropboxPath: "/Site Visits/willow-4/report-7.pdf" },
        ],
      });
      const result = await purgeExpiredWalkthroughs(d);
      expect(result.folderMismatch).toBe(true);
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
