import { describe, expect, it } from "vitest";
import {
  countUnfencedArchives,
  expiredArchiveQuery,
  markArchivePurged,
  markPurgedQuery,
  unfencedArchiveCountQuery,
} from "./walkthrough-purge-store";
import type { ExpiredArchive } from "./walkthrough-purge";

/**
 * The purge's SQL, rendered through the real dialect with no database.
 *
 * These statements decide which files are removed from the client's Dropbox,
 * and every one of the conditions below is a refusal that could have been
 * written in the loop instead. They are in the WHERE clause on purpose: the
 * pass reads a window ordered by age with a limit on it, so a row refused after
 * the window is drawn takes a slot in it on every tick for ever and nothing
 * behind it is ever reached. Deleting a clause here does not break a type or
 * fail a route test; it silently widens what gets deleted. So the clauses are
 * asserted directly.
 *
 * `dropbox-sync-sql-gate.mjs` EXECUTES these against PGlite, which proves more,
 * but that gate is manual. This is what CI actually runs.
 */

const CUTOFF = new Date("2026-08-01T12:00:00Z");
// Drizzle serialises a Date into the bound parameter, so the rendered params
// carry the string rather than the object the query was built with.
const CUTOFF_PARAM = CUTOFF.toISOString();
const ROOT = '{".tag":"root","root":"3232789171"}';

function sqlOf(query: { toSQL: () => { sql: string; params: unknown[] } }) {
  return query.toSQL();
}

const row: ExpiredArchive = {
  id: 7,
  dropboxPath: "/Site Visit Videos/willow-4/a.mov",
  dropboxId: "id:file7",
  dropboxRev: "rev7",
  dropboxPathRoot: ROOT,
};

describe("expiredArchiveQuery", () => {
  it("reads only rows past the cutoff", () => {
    const { sql, params } = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500));
    expect(sql).toMatch(/"archived_at"\s*<\s*\$\d/);
    expect(params).toContain(CUTOFF_PARAM);
  });

  it("reads only rows that have not already been purged", () => {
    const { sql } = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500));
    expect(sql).toMatch(/"purged_at"\s+is\s+null/i);
  });

  /**
   * THE FENCE. A row with no Dropbox id cannot be addressed by identity, and
   * the only alternative is addressing it by a year-old path, which is the
   * defect this whole feature is shaped around. Excluded here rather than in
   * the loop so it cannot occupy the window.
   */
  /**
   * BOTH HALVES OF THE FENCE, and the id's SHAPE rather than merely its
   * presence. The client refuses a malformed id as a failure of that row, and a
   * row that fails AFTER the window is drawn returns at the head of the
   * ordering on every tick for ever. So the shape belongs here, where it cannot
   * occupy a slot. The revision is required because a delete without
   * `parent_rev` removes whatever is at that id now, recursively if it is a
   * folder.
   */
  it("reads only rows whose fence is complete and well formed", () => {
    const { sql } = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500));
    expect(sql).toMatch(/"dropbox_id"\s+like\s+'id:%'/i);
    expect(sql).toMatch(/"dropbox_rev"\s+is\s+not\s+null/i);
    // A SUPERSET of what `deleteFile` refuses. Matching its whitespace rule by
    // hand does not work: `btrim` strips spaces only while JavaScript's `trim`
    // also strips tabs, so a tab-only revision passed here and was rejected
    // there, which wedges the ordered window. Alphanumeric cannot be
    // whitespace-only, so the two can never disagree.
    expect(sql).toMatch(/"dropbox_rev"\s*~\s*'\^\[\[:alnum:\]\]\+\$'/i);
  });

  /**
   * A file id means nothing in another namespace, and an `id:` delete there
   * answers not_found, which the pass heals by marking the row purged. Without
   * this clause a changed root marks the whole table purged with every file
   * still in the client's account.
   *
   * `IS NOT DISTINCT FROM`, not `=`: the resolved root is null on a personal
   * account and `null = null` is null, which would exclude every row on exactly
   * the account where the comparison should trivially pass.
   */
  it("reads only rows written under the namespace it was given", () => {
    const { sql, params } = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500));
    expect(sql).toMatch(/"dropbox_path_root"\s+is\s+not\s+distinct\s+from/i);
    expect(sql).not.toMatch(/"dropbox_path_root"\s*=/);
    expect(params).toContain(ROOT);
  });

  it("carries a null namespace as a bound parameter rather than inlining it", () => {
    const { params } = sqlOf(expiredArchiveQuery(CUTOFF, null, 500));
    expect(params).toContain(null);
  });

  // Oldest first, so the population drains in the order it expired rather than
  // in whatever order the planner returns.
  it("takes the oldest rows first, up to the limit", () => {
    const { sql, params } = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500));
    expect(sql).toMatch(/order by\s+(?:"[a-z_]+"\.)?"archived_at"/i);
    expect(sql).not.toMatch(/order by\s+(?:"[a-z_]+"\.)?"archived_at"\s+desc/i);
    expect(params).toContain(500);
  });

  it("selects the fence, not only the path", () => {
    const { sql } = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500));
    expect(sql).toContain('"dropbox_id"');
    expect(sql).toContain('"dropbox_rev"');
  });
});

describe("unfencedArchiveCountQuery", () => {
  /**
   * The complement of the fence clauses above: expired, unpurged, and either
   * missing an id or written under a different namespace. These are a permanent
   * leak of the client's storage, so the count is what tells somebody to go and
   * look.
   */
  it("counts expired rows that no pass can ever address", () => {
    const { sql, params } = sqlOf(unfencedArchiveCountQuery(CUTOFF, ROOT));
    expect(sql).toMatch(/"dropbox_id"\s+is\s+null/i);
    // The complement of the window above, so every condition that excludes a
    // row there must include it here. A row excluded by both is invisible.
    expect(sql).toMatch(/"dropbox_id"\s+not\s+like\s+'id:%'/i);
    expect(sql).toMatch(/"dropbox_rev"\s+is\s+null/i);
    // The exact complement of the window: a row it refuses for its revision
    // must be counted here, or it is invisible in both directions.
    expect(sql).toMatch(/"dropbox_rev"\s*!~\s*'\^\[\[:alnum:\]\]\+\$'/i);
    expect(sql).toMatch(/"dropbox_path_root"\s+is\s+distinct\s+from/i);
    expect(sql).toMatch(/"purged_at"\s+is\s+null/i);
    expect(sql).toMatch(/"archived_at"\s*<\s*\$\d/);
    expect(params).toContain(ROOT);
  });

  // The two conditions are alternatives, not both required. Anded, a row with
  // no id under the CURRENT namespace would be counted as fine and then
  // excluded by the select, so it would be invisible in both directions.
  it("counts a row that fails either condition", () => {
    const { sql } = sqlOf(unfencedArchiveCountQuery(CUTOFF, ROOT));
    expect(sql).toMatch(/is\s+null\s+or\s+/i);
  });
});

describe("markPurgedQuery", () => {
  /**
   * FENCED ON EVERYTHING THAT SELECTED THE ROW, the way `recordSuccess` fences
   * the delivery sweeper's own write. An id alone does not prove this is the
   * row the pass acted on: support code editing `dropbox_path` between the
   * select and this write would stamp `purged_at` on a row now naming a file
   * that was never deleted.
   */
  it("fences on everything that selected the row", () => {
    const { sql, params } = sqlOf(markPurgedQuery(row, CUTOFF));
    expect(sql).toMatch(/"id"\s*=\s*\$\d/);
    expect(sql).toMatch(/"dropbox_path"\s*=\s*\$\d/);
    expect(sql).toMatch(/"dropbox_id"\s*=\s*\$\d/);
    // The revision and the namespace are selection inputs too. Without them the
    // docblock's claim was false: a row whose namespace changed between the
    // select and this write would be stamped on the strength of a `not_found`
    // answered about a different account.
    expect(sql).toMatch(/"dropbox_rev"\s*=\s*\$\d/);
    expect(sql).toMatch(/"dropbox_path_root"\s+is\s+not\s+distinct\s+from/i);
    expect(params).toContain(row.dropboxPath);
    expect(params).toContain(row.dropboxId);
    expect(params).toContain(row.dropboxRev);
  });

  // So a second stamp changes nothing rather than overwriting a timestamp that
  // already recorded when the file actually went.
  it("refuses to stamp a row that is already purged", () => {
    const { sql } = sqlOf(markPurgedQuery(row, CUTOFF));
    expect(sql).toMatch(/"purged_at"\s+is\s+null/i);
  });

  /**
   * THE ROW COUNT IS READ, which is the only reason this returns anything.
   * Zero rows is reachable and it is not benign: it means a delete happened
   * that nothing now records.
   */
  it("returns the rows it changed", () => {
    const { sql } = sqlOf(markPurgedQuery(row, CUTOFF));
    expect(sql).toMatch(/returning/i);
  });

  it("writes the timestamp it was given", () => {
    const { params } = sqlOf(markPurgedQuery(row, CUTOFF));
    expect(params).toContain(CUTOFF_PARAM);
  });
});

/**
 * The adapters that turn a statement's rows into the answer the pass acts on.
 *
 * THESE EXIST BECAUSE A BATTERY FOUND THEM UNCOVERED. `markArchivePurged` was
 * reached by no test at all: replacing `stamped.length === 1` with `return true`
 * passed all 250 tests, because the SQL either side was pinned and the wire
 * between them was not.
 *
 * The trap worth naming is the test that looked like coverage. "returns the
 * rows it changed" above asserts the statement EMITS `returning`; it cannot say
 * whether anybody reads the result, and its docblock claims the row count is
 * read. A docblock naming a defect is not a test for it.
 *
 * Both directions, every time. A one-row-only test is killed by nothing: the
 * zero-row case is the whole point, because zero rows means a file was deleted
 * from the client's Dropbox and no row records it.
 */
describe("the row-count adapters", () => {
  describe("markArchivePurged", () => {
    it("reports a stamped row", async () => {
      await expect(
        markArchivePurged(row, CUTOFF, async () => [{ id: 7 }]),
      ).resolves.toBe(true);
    });

    // THE LOAD-BEARING ONE. False is what raises `lostMarks`, which is the last
    // alarm before a deletion nothing records.
    it("reports a row that was not stamped", async () => {
      await expect(
        markArchivePurged(row, CUTOFF, async () => []),
      ).resolves.toBe(false);
    });

    it("passes the row and the timestamp straight through", async () => {
      const seen: unknown[] = [];
      await markArchivePurged(row, CUTOFF, async (r, at) => {
        seen.push(r, at);
        return [{ id: 7 }];
      });
      expect(seen).toEqual([row, CUTOFF]);
    });
  });

  describe("countUnfencedArchives", () => {
    it("reads the count the statement returned", async () => {
      await expect(
        countUnfencedArchives(CUTOFF, ROOT, async () => [{ value: 4 }]),
      ).resolves.toBe(4);
    });

    // Zero is a real answer and must not be confused with an absent row.
    it("reads a count of zero as zero", async () => {
      await expect(
        countUnfencedArchives(CUTOFF, ROOT, async () => [{ value: 0 }]),
      ).resolves.toBe(0);
    });

    it("treats an empty result as zero rather than throwing", async () => {
      await expect(
        countUnfencedArchives(CUTOFF, ROOT, async () => []),
      ).resolves.toBe(0);
    });

    it("passes the cutoff and the namespace straight through", async () => {
      const seen: unknown[] = [];
      await countUnfencedArchives(CUTOFF, ROOT, async (c, r) => {
        seen.push(c, r);
        return [{ value: 0 }];
      });
      expect(seen).toEqual([CUTOFF, ROOT]);
    });
  });
});

/**
 * The window and the count must be exact complements.
 *
 * A row the window refuses and the count ignores is invisible in both
 * directions: nothing deletes it and nothing reports that nothing can. This is
 * asserted as a property over the fence conditions rather than one example at a
 * time, because the pair drifted once already: the empty-revision case was
 * refused by the client, selected by the window, and counted by neither.
 */
describe("the window and the unreachable count are complements", () => {
  const conditions = [
    "dropbox_id",
    "dropbox_rev",
    "dropbox_path_root",
    "purged_at",
    "archived_at",
  ];

  it.each(conditions)("both statements mention %s", (column) => {
    const window = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500)).sql;
    const count = sqlOf(unfencedArchiveCountQuery(CUTOFF, ROOT)).sql;
    expect(window).toContain(`"${column}"`);
    expect(count).toContain(`"${column}"`);
  });

  // Every emptiness test in one is an emptiness test in the other. A `btrim`
  // on only one side is exactly how the pair came apart.
  it("tests the revision's shape on both sides, in opposite directions", () => {
    const window = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500)).sql;
    const count = sqlOf(unfencedArchiveCountQuery(CUTOFF, ROOT)).sql;
    expect(window).toMatch(/"dropbox_rev"\s*~\s*'/);
    expect(window).not.toMatch(/"dropbox_rev"\s*!~/);
    expect(count).toMatch(/"dropbox_rev"\s*!~\s*'/);
  });

  // And the id's shape, the other condition that lives only in SQL.
  it("tests the id's shape on both sides", () => {
    const window = sqlOf(expiredArchiveQuery(CUTOFF, ROOT, 500)).sql;
    const count = sqlOf(unfencedArchiveCountQuery(CUTOFF, ROOT)).sql;
    expect(window).toMatch(/like\s+'id:%'/i);
    expect(count).toMatch(/not\s+like\s+'id:%'/i);
  });
});
