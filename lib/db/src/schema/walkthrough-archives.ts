import {
  pgTable,
  serial,
  integer,
  text,
  bigint,
  timestamp,
  index,
} from "drizzle-orm/pg-core";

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

    archivedAt: timestamp("archived_at").notNull().defaultNow(),
  },
  (table) => [
    // The purge asks "what is older than the retention period", so the index is
    // on the age. Nothing looks a walkthrough up by job or report today; if
    // something does, it will want its own index and should say why.
    index("walkthrough_archives_archived_at_idx").on(table.archivedAt),
  ],
);

export type WalkthroughArchive = typeof walkthroughArchivesTable.$inferSelect;
