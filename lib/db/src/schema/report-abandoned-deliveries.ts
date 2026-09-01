import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { reportsTable } from "./reports";
import { DB_NOW_NAIVE } from "./sql-time";

/**
 * Files this system knowingly left in a folder the report has since left.
 *
 * A CURRENT ORPHAN INVENTORY, and deliberately not an audit ledger. It answers
 * one question, "which files should somebody go and delete", and it is written
 * so that question stays answerable. It does NOT record who moved the report,
 * which revision the abandoned file carried, or what it contained. An immutable
 * delivery-event ledger is a different table with different rules, and calling
 * this one an audit trail would be a promise it cannot keep.
 *
 * `on delete cascade` therefore drops the row while the Dropbox file survives.
 * That is the same trade `report_dropbox_syncs` already makes, and its comment
 * on `report_id` says so: deleting a report destroys the only record of what was
 * pushed. Deleting a report is already a decision to stop tracking its
 * delivery, and a row pointing at a report nobody can open is worse than no row.
 *
 * WHY IT EXISTS AT ALL. Not for the re-filing feature by itself. The sweeper can
 * orphan a file with no move involved: `SYNC_LEASE_SECONDS` bounds the lease at
 * 300s, but only the upload leg of the work it covers is bounded, so a slow
 * render can put the upload outside its own lease. If the report is re-filed in
 * that window the sync row is gone by the time the upload lands, `recordSuccess`
 * updates nothing, and the file sits in the old folder with the log line
 * reporting a successful push. `recordSuccess` writes here on a zero-row update
 * for exactly that reason, and it is the writer that matters: the sweeper is the
 * side that KNOWS a path was written.
 */
export const reportAbandonedDeliveriesTable = pgTable(
  "report_abandoned_deliveries",
  {
    id: serial("id").primaryKey(),

    // NOT the primary key, unlike `report_dropbox_syncs`. One report can leave
    // several copies behind: each re-filing of an already-delivered report
    // strands the file from the delivery before it. A single row per report
    // would silently forget every copy but the last, and forgetting a file that
    // really is in the client's folder is the exact failure this table exists
    // to prevent.
    reportId: integer("report_id")
      .notNull()
      .references(() => reportsTable.id, { onDelete: "cascade" }),

    // STORED RELATIVE to the configured root, because that is the form
    // `report_dropbox_syncs.dropbox_path` is frozen in and this value is copied
    // straight from it. Never recomputed: the whole point is to record where the
    // file actually went, and a recomputed path would name where it would go
    // today.
    //
    // The FULL path, not the folder segment. The folder tells a reader where to
    // look; the path tells them which file to delete, and deleting it is the
    // only resolution this system does not perform itself.
    dropboxPath: text("dropbox_path").notNull(),

    // When Dropbox received the file that is now abandoned. Copied from the
    // `synced_at` of the delivery being stranded, so the panel can say when the
    // stale copy went rather than when somebody noticed.
    //
    // NOT NULL on purpose, and it is a real constraint rather than tidiness. It
    // makes "insert a row for a path that was computed but never uploaded" fail
    // loudly instead of silently: `dropbox_path` is frozen when the path is
    // COMPUTED, so a report whose upload never succeeded carries a path and no
    // file. A row for that path would send somebody hunting for something that
    // does not exist.
    deliveredAt: timestamp("delivered_at").notNull(),

    // When this system stopped considering the file current, which is the moment
    // the report left the jobsite that path belongs to.
    abandonedAt: timestamp("abandoned_at").notNull().default(DB_NOW_NAIVE),
  },
  (table) => [
    // Two moves that strand the same path record one row, not two, and the
    // second refreshes the first through `ON CONFLICT DO UPDATE`. Reachable:
    // move A to B, redeliver into B, move back to A, redeliver into A, move to B
    // again.
    //
    // It also serves the `report_id` lookup the read uses, as a leading-column
    // prefix, so no second index is needed here. Written down because the next
    // reader will otherwise add one.
    unique("report_abandoned_deliveries_report_path").on(
      table.reportId,
      table.dropboxPath,
    ),
  ],
);

export type ReportAbandonedDelivery =
  typeof reportAbandonedDeliveriesTable.$inferSelect;
