import {
  pgTable,
  serial,
  integer,
  text,
  bigint,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import { DB_NOW_NAIVE } from "./sql-time";

/**
 * Where a walkthrough's footage was filed in the client's Dropbox.
 *
 * DELIBERATELY NO FOREIGN KEY, to `reports` or to `report_jobs`, and that
 * absence is the entire reason this is its own table rather than four more
 * columns on `report_jobs`.
 *
 * `report_jobs.report_id` is `ON DELETE CASCADE`, and `DELETE /reports/:id`
 * exists and is a hard delete. So a PM removing a report takes the job row with
 * it. Had the record of the upload lived there, deleting a report would destroy
 * the only note of a 500MB file sitting in TME's account: nothing would name it,
 * and the retention purge that is meant to remove it a year later could not see
 * it to remove. The file would outlive every record of itself.
 *
 * The columns that DO belong on `report_jobs` are the ones about the LOCAL file,
 * because they answer "may this be deleted from our disk" and they should die
 * with the row that names the path. This table answers "what is in the client's
 * account", which is a fact about the client's account and survives anything we
 * do to our own rows.
 *
 * `job_id` and `report_id` are plain integers for that reason. They are
 * provenance, not references: they say where the file came from, and they stay
 * readable after the rows they name are gone.
 */
export const walkthroughArchivesTable = pgTable(
  "walkthrough_archives",
  {
    id: serial("id").primaryKey(),

    // Which upload this was. Not a reference: see the table's own note.
    jobId: integer("job_id").notNull(),

    // Which report it produced. Nullable because a report can be deleted, and
    // because this column is provenance rather than a pointer anything follows.
    reportId: integer("report_id"),

    /**
     * The full path inside the client's Dropbox, including the configured root.
     *
     * UNIQUE, and stored whole rather than relative, which is the opposite of
     * the choice `dropboxRelativePdfPath` makes for the PDF and the difference
     * is deliberate. A PDF is re-uploaded whenever its report changes, so the
     * root is joined fresh each time and moving the root relocates the whole
     * population on the next tick. A walkthrough is uploaded exactly once and
     * never again, so what matters is not where it WOULD go but where it WENT.
     * The purge (card 86bbqg4wf) has to delete the file that exists, and a
     * recomputed path after somebody edits the root folder names a file that
     * was never written.
     *
     * The unique constraint is what makes a re-run harmless: a second attempt
     * at the same destination is refused by the database rather than recorded
     * twice.
     */
    dropboxPath: text("dropbox_path").notNull().unique(),

    /**
     * What was uploaded, in bytes.
     *
     * `bigint` with `mode: "number"`: a walkthrough is capped at 500MB, which is
     * far inside the safe integer range, and reading it as a string would make
     * every arithmetic caller convert. The wider column is there because the cap
     * is a product decision that can be raised, and widening a column later
     * requires a migration where choosing the wider one now costs nothing.
     */
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),

    /**
     * Dropbox's own id for the object that was written, and the revision it was
     * written at.
     *
     * THE FENCING TOKEN THE PURGE DELETES BY, and the reason it exists is that
     * `dropbox_path` is not an identity. The path above is frozen at upload and
     * read back a year later, and `render.yaml` says in as many words that these
     * folders belong to the client to reorganise. A jobsite folder renamed aside
     * and recreated gets a file at the same generated name, because that name is
     * deterministic in the report and project ids. Deleting by path would remove
     * the client's file, mark the row purged, and never retry. `files/delete_v2`
     * is also recursive, so the same collision against a FOLDER would take
     * everything under it.
     *
     * `id:<file_id>` addresses the object we uploaded and nothing else, and
     * `parent_rev` makes the delete refuse if that object has changed since. A
     * later file at the same path is unreachable by construction rather than by
     * a check somebody has to remember.
     *
     * NULLABLE, because two rows written on 2026-08-31 predate these columns and
     * can never have one. The purge excludes a null fence in SQL rather than in
     * its loop: a refusal computed after the window is drawn occupies a slot in
     * a stable ordering for ever, and nothing behind it is ever reached.
     */
    dropboxId: text("dropbox_id"),
    dropboxRev: text("dropbox_rev"),

    /**
     * Which half of the team account the id above lives in.
     *
     * A Dropbox file id is scoped to a namespace, and TME is a team account with
     * two roots (`dropbox-client.ts` resolves this per session). An `id:` delete
     * issued against the WRONG root answers `path_lookup/not_found`, which is
     * character for character what a file that is genuinely gone answers. The
     * purge treats not_found as a heal and marks the row purged, so without this
     * column a single regression in root resolution would mark the entire
     * population purged while every file sat untouched in the client's account.
     *
     * Recording the root and comparing it is the only thing that separates "the
     * file is gone" from "you asked the wrong account". Null means "resolved to
     * the member's own files", which is what a personal account looks like, so
     * the comparison is `IS NOT DISTINCT FROM` rather than `=`.
     */
    dropboxPathRoot: text("dropbox_path_root"),

    archivedAt: timestamp("archived_at").notNull().default(DB_NOW_NAIVE),

    /**
     * When the retention purge removed the file, or found it already gone.
     *
     * THE ROW IS KEPT RATHER THAN DELETED. Dropping it would free the UNIQUE on
     * `dropbox_path` above, and a later upload could then reuse a path that once
     * held different footage with nothing recording that it had. It would also
     * lose the only evidence the footage ever existed, which is the whole reason
     * this table has no foreign key.
     */
    purgedAt: timestamp("purged_at"),
  },
  (table) => [
    // The purge asks "what is older than the retention period", so the index is
    // on the age. Nothing looks a walkthrough up by job or report today; if
    // something does, it will want its own index and should say why.
    //
    // ONE INDEX, not a second partial one on `purged_at IS NULL`. The purge's
    // predicate is narrower than this index, but the table gains a row per
    // walkthrough and production ran eight jobs in twenty-four days, so the
    // whole population is the size of a page. A second index would be the one
    // part of this migration that can fail, for a scan that was never going to
    // be measurable.
    index("walkthrough_archives_archived_at_idx").on(table.archivedAt),
  ],
);

export type WalkthroughArchive = typeof walkthroughArchivesTable.$inferSelect;
