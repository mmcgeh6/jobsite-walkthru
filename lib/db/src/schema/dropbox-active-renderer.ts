import { pgTable, integer, text, timestamp, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { DB_NOW_NAIVE } from "./sql-time";

/**
 * WHICH BUILD OF THE PDF RENDERER MAY ACT ON A RENDERER-ONLY DIFFERENCE.
 *
 * One row, ever, and the CHECK is what makes "one row" a property of the
 * database rather than a habit of the writers. Upserted at boot by
 * `dropbox-sync-boot.ts` with the booting process's own `PDF_LAYOUT_VERSION`;
 * last successful boot wins.
 *
 * WHY THIS TABLE EXISTS AT ALL, because the obvious design has no table. The
 * eligibility predicate wants to ask "was the delivered file drawn by an older
 * renderer than the current one", and the obvious clause compares the stored
 * digest against the running build's own constant. That clause was written,
 * reviewed and pulled: for a few minutes of every deploy two builds tick the
 * same database, each considers the OTHER's rendering stale, and they
 * alternate a full render and a full overwrite of the general contractor's
 * file every thirty seconds. A digest of source cannot be ordered, so neither
 * process can tell an improvement from a revert.
 *
 * This row is the fence. Both overlapping processes read the SAME row, and the
 * clause additionally requires the reader's own bound constant to EQUAL the
 * row, so at most one of the two builds can ever see a renderer-only
 * difference as work. The moment the new build boots and writes this row, the
 * old build's clause evaluates false on a live read, with nothing cached and
 * nothing to invalidate.
 *
 * WHAT LAST-BOOT-WINS COSTS, stated rather than discovered: a new instance
 * that writes this row and then fails its health check leaves a version here
 * that no live process matches, so renderer-only delivery pauses until the
 * next successful deploy. An old instance restarting during the overlap can
 * re-assert its own version the same way. Both park the proactive clause;
 * neither can make two builds fight, which is the failure this row exists to
 * prevent, and reactive delivery (content, rename) never reads this table.
 */
export const dropboxActiveRendererTable = pgTable(
  "dropbox_active_renderer",
  {
    id: integer("id").primaryKey(),
    layoutVersion: text("layout_version").notNull(),
    activatedAt: timestamp("activated_at").notNull().default(DB_NOW_NAIVE),
  },
  (table) => [
    check("dropbox_active_renderer_single_row", sql`${table.id} = 1`),
  ],
);

export type DropboxActiveRenderer =
  typeof dropboxActiveRendererTable.$inferSelect;
