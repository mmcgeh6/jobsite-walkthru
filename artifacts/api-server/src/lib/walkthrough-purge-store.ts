import { and, count, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { db, walkthroughArchivesTable } from "@workspace/db";
import type { ExpiredArchive } from "./walkthrough-purge";

/**
 * The statements the retention purge runs, each exported on its own.
 *
 * SEPARATE AND EXPORTED so a test can render them through the real dialect with
 * no database, the way `orphan-artifact-sweep-sql.test.ts` and
 * `projects-count-sql.test.ts` do. That is not testability for its own sake:
 * these statements decide which files are about to be removed from the client's
 * Dropbox, and a wrong one fails silently in the dangerous direction. The
 * PGlite gate executes them too, but that gate is manual, so a rendered
 * assertion is what CI actually has.
 *
 * Building a drizzle query is lazy, so calling one of these connects to nothing
 * until it is awaited.
 */

/**
 * The rows one pass may delete.
 *
 * FOUR CONDITIONS, and three of them are refusals that could have been written
 * in the loop instead. They are here on purpose. The pass reads a window
 * ordered by age with a limit on it, so a row refused after the window is drawn
 * takes a slot in that window on every tick for ever, and nothing behind it is
 * ever reached. A refusal in the WHERE clause cannot wedge the queue.
 *
 *   - `archived_at < cutoff`: the retention itself.
 *   - `purged_at IS NULL`: not already done.
 *   - `dropbox_id LIKE 'id:%'` and a non-empty `dropbox_rev`: the fence, BOTH
 *     halves. The revision must be alphanumeric rather than merely non-null:
 *     `deleteFile` refuses one that is blank, because an empty `parent_rev` is
 *     the same request as none, and admitting a row it then refuses puts that
 *     row back at the head of this window on every tick. Alphanumeric is a
 *     SUPERSET of that refusal, so the two cannot disagree. Rows written before these columns existed can never be addressed
 *     safely and are excluded rather than deleted by path. The SHAPE of the id
 *     is checked here rather than only in the client: the client refuses a
 *     malformed one as a failure of that row, and a row that fails after the
 *     window is drawn comes back at the head of it on every tick for ever. The
 *     revision is required because `delete_v2` without `parent_rev` will remove
 *     whatever is at that id now, including a folder, recursively.
 *   - `dropbox_path_root IS NOT DISTINCT FROM $root`: written under the same
 *     Dropbox namespace this session resolves. A file id means nothing in
 *     another namespace, and an `id:` delete there answers `not_found`, which
 *     the pass treats as "already gone" and marks purged. Without this clause a
 *     changed root would mark the whole table purged with every file untouched.
 *
 * `IS NOT DISTINCT FROM` rather than `=`, because the resolved root is null on
 * a personal account and `null = null` is null, which would exclude every row
 * on precisely the account where the comparison should trivially pass.
 */
export function expiredArchiveQuery(
  cutoff: Date,
  pathRoot: string | null,
  limit: number,
) {
  return db
    .select({
      id: walkthroughArchivesTable.id,
      dropboxPath: walkthroughArchivesTable.dropboxPath,
      dropboxId: walkthroughArchivesTable.dropboxId,
      dropboxRev: walkthroughArchivesTable.dropboxRev,
      dropboxPathRoot: walkthroughArchivesTable.dropboxPathRoot,
    })
    .from(walkthroughArchivesTable)
    .where(
      and(
        lt(walkthroughArchivesTable.archivedAt, cutoff),
        isNull(walkthroughArchivesTable.purgedAt),
        sql`${walkthroughArchivesTable.dropboxId} like 'id:%'`,
        isNotNull(walkthroughArchivesTable.dropboxRev),
        // A SUPERSET OF WHAT `deleteFile` REFUSES, which is the property that
        // matters rather than the exact spelling.
        //
        // `deleteFile` rejects a revision that is empty after `trim()`, because
        // an empty `parent_rev` is the same request as none. If this window
        // admitted a row that refusal then rejects, the row would return at the
        // head of the ordering on every tick for ever: the precise wedge the
        // id-shape clause was moved in here to prevent.
        //
        // Matching the two whitespace rules by hand does not work, and the
        // attempt is what produced this comment. `btrim` strips SPACES only,
        // while JavaScript's `trim` strips tabs, newlines and unicode spaces
        // too, so a tab-only revision passed here and was rejected there. Any
        // pair of hand-written rules has that shape somewhere.
        //
        // So this asks for the positive form instead: alphanumeric throughout,
        // which no whitespace of any kind satisfies. A string this admits can
        // never be whitespace-only, so `deleteFile` can never reject what this
        // selected, whatever either rule is later edited to.
        //
        // It does assert a format, which the id check deliberately avoids. The
        // difference is the failure: a revision Dropbox stops spelling this way
        // shows up in the unreachable count, loudly, rather than being deleted
        // wrongly or wedging the queue.
        sql`${walkthroughArchivesTable.dropboxRev} ~ '^[[:alnum:]]+$'`,
        sql`${walkthroughArchivesTable.dropboxPathRoot} is not distinct from ${pathRoot}`,
      ),
    )
    .orderBy(walkthroughArchivesTable.archivedAt)
    .limit(limit);
}

/**
 * The expired rows this pass may NOT delete: no fence, or another namespace.
 *
 * Counted rather than listed because the number is what an operator acts on and
 * the population is unbounded in principle. A non-zero count is permanent: no
 * pass will ever remove these, so they are a standing leak of the client's
 * storage and want a person, not a retry.
 *
 * AN EXPLICIT SELECT RATHER THAN `db.$count`, so it can be rendered and read by
 * a test with no database. `$count` returns a thenable rather than a query, so
 * the statement deciding which rows are reported as permanently unreachable
 * would have had no CI coverage at all.
 *
 * `count()` from drizzle rather than a raw `count(*)` template: CLAUDE.md
 * records that a column reference inside a raw `sql` template renders
 * UNQUALIFIED when it is also a selected field, which silently produced a
 * correlated subquery comparing a foreign key to its own id.
 */
export function unfencedArchiveCountQuery(
  cutoff: Date,
  pathRoot: string | null,
) {
  return db
    .select({ value: count() })
    .from(walkthroughArchivesTable)
    .where(
      and(
        lt(walkthroughArchivesTable.archivedAt, cutoff),
        isNull(walkthroughArchivesTable.purgedAt),
        // EITHER condition makes a row unreachable, so this is an OR. Anded, a
        // row with no id under the current namespace would be counted as fine
        // here and excluded by the select above, making it invisible both ways.
        sql`(${walkthroughArchivesTable.dropboxId} is null
          or ${walkthroughArchivesTable.dropboxId} not like 'id:%'
          or ${walkthroughArchivesTable.dropboxRev} is null
          or ${walkthroughArchivesTable.dropboxRev} !~ '^[[:alnum:]]+$'
          or ${walkthroughArchivesTable.dropboxPathRoot} is distinct from ${pathRoot})`,
      ),
    );
}

/**
 * Stamp one row as purged, FENCED ON EVERYTHING THAT SELECTED IT.
 *
 * `id` alone does not prove this is the row the pass acted on.
 * `recordSuccess` in `dropbox-sync-store.ts` makes the same argument for the
 * delivery sweeper and is the precedent this copies: a row can change under a
 * pass that already read it. Support code editing `dropbox_path` between the
 * select and this write would otherwise stamp `purged_at` on a row now naming a
 * file that was never deleted, and the file it did delete would have no record
 * at all.
 *
 * `purged_at IS NULL` is in the fence too, so a second stamp is zero rows
 * rather than a silently overwritten timestamp.
 *
 * THE ROW COUNT IS READ, which is why this returns a boolean rather than void.
 * Zero rows is reachable and it is not benign: it means a delete happened that
 * nothing now records. The caller logs it under its own sentence.
 */
export function markPurgedQuery(row: ExpiredArchive, at: Date) {
  return db
    .update(walkthroughArchivesTable)
    .set({ purgedAt: at })
    .where(
      and(
        eq(walkthroughArchivesTable.id, row.id),
        eq(walkthroughArchivesTable.dropboxPath, row.dropboxPath),
        eq(walkthroughArchivesTable.dropboxId, row.dropboxId),
        // THE REVISION AND THE NAMESPACE TOO, because both are inputs to the
        // selection and to the delete. An earlier version fenced on the path
        // and the id only, and the docblock still claimed "everything that
        // selected it": a row whose namespace changed between the select and
        // the mark would be stamped on the strength of a `not_found` that was
        // answered about a different account.
        eq(walkthroughArchivesTable.dropboxRev, row.dropboxRev),
        sql`${walkthroughArchivesTable.dropboxPathRoot} is not distinct from ${row.dropboxPathRoot}`,
        isNull(walkthroughArchivesTable.purgedAt),
      ),
    )
    .returning({ id: walkthroughArchivesTable.id });
}

export async function selectExpiredArchives(
  cutoff: Date,
  pathRoot: string | null,
  limit: number,
): Promise<ExpiredArchive[]> {
  const rows = await expiredArchiveQuery(cutoff, pathRoot, limit);
  // `dropbox_id` is nullable in the schema and non-null in the window, because
  // the WHERE excludes nulls. The narrowing is asserted rather than assumed so
  // a future edit that drops the clause fails here instead of handing
  // `id:null` to a delete.
  return rows.map((row) => {
    if (row.dropboxId === null || row.dropboxRev === null) {
      throw new Error(
        "the expired-archive window returned a row with no Dropbox id or revision; its fence clause has been removed",
      );
    }
    return {
      id: row.id,
      dropboxPath: row.dropboxPath,
      dropboxId: row.dropboxId,
      dropboxRev: row.dropboxRev,
      dropboxPathRoot: row.dropboxPathRoot,
    };
  });
}

/**
 * THE QUERY IS INJECTABLE, and only these two adapters have that seam.
 *
 * It is here because a mutation battery found the hole it closes: replacing
 * `stamped.length === 1` below with `return true` passed all 250 tests. The SQL
 * either side of it is pinned, the pass's use of the boolean is pinned, and the
 * wire between them was not, because reaching this line needs a database and CI
 * has none.
 *
 * What that mutant costs in production is the last alarm before an unrecorded
 * deletion: the pass removes a file from the client's Dropbox, the stamp matches
 * zero rows because the row changed underneath it, and `lostMarks` stays zero,
 * so nothing is logged. The row is re-read every tick, answers already-gone, and
 * fails to stamp again, silently, for ever.
 *
 * The seam is deliberately narrow: a default parameter, used by nothing in the
 * product, so the wiring a caller gets is the real query.
 */
type MarkQuery = (row: ExpiredArchive, at: Date) => Promise<{ id: number }[]>;
type CountQuery = (
  cutoff: Date,
  pathRoot: string | null,
) => Promise<{ value: number }[]>;

export async function countUnfencedArchives(
  cutoff: Date,
  pathRoot: string | null,
  run: CountQuery = unfencedArchiveCountQuery,
): Promise<number> {
  const rows = await run(cutoff, pathRoot);
  return rows[0]?.value ?? 0;
}

export async function markArchivePurged(
  row: ExpiredArchive,
  at: Date,
  run: MarkQuery = markPurgedQuery,
): Promise<boolean> {
  const stamped = await run(row, at);
  // EXACTLY ONE. `id` is the primary key so two is impossible, and writing it
  // as `>= 1` would make a statement that had lost its fence read as success.
  return stamped.length === 1;
}
