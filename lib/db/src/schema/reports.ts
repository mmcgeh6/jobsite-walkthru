import { pgTable, serial, text, integer, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { usersTable } from "./users";

export const reportsTable = pgTable(
  "reports",
  {
    id: serial("id").primaryKey(),
    projectName: text("project_name"),
    walkthroughDate: text("walkthrough_date"),
    summary: text("summary").notNull(),
    overallStatus: text("overall_status").notNull(),
    actionItemsForGc: jsonb("action_items_for_gc").notNull().$type<string[]>(),
    pdfPath: text("pdf_path"),
    // The PM whose session generated this report. Nullable for two reasons that
    // will not go away: reports created before this column existed have no owner
    // and inventing one would be a lie, and `onDelete: "set null"` means removing
    // a user orphans their reports rather than destroying client deliverables.
    // Anything reading this must therefore handle null. It is not a transitional
    // state that a backfill will one day clear.
    createdBy: integer("created_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  // "My reports" (card 86bb0vk3r) filters the list on this column, and the list
  // endpoint already sorts the whole table by created_at, so index it now while
  // the table is small, rather than during the card that adds the filter.
  (table) => [index("reports_created_by_idx").on(table.createdBy)],
);

export const findingsTable = pgTable(
  "findings",
  {
    id: serial("id").primaryKey(),
    reportId: integer("report_id")
      .notNull()
      .references(() => reportsTable.id, { onDelete: "cascade" }),
    findingOrder: integer("finding_order").notNull(),
    timestamp: text("timestamp").notNull(),
    title: text("title").notNull(),
    location: text("location").notNull(),
    description: text("description").notNull(),
    status: text("status").notNull(),
    trade: text("trade"),
    screenshotPath: text("screenshot_path"),
  },
  // Findings are always queried and grouped by report_id (see reports.ts routes),
  // and the FK cascade deletes on it — index it. (CodeRabbit review, PR #9.)
  (table) => [index("findings_report_id_idx").on(table.reportId)],
);

export const insertReportSchema = createInsertSchema(reportsTable).omit({ id: true, createdAt: true });
export const insertFindingSchema = createInsertSchema(findingsTable).omit({ id: true });

export type InsertReport = z.infer<typeof insertReportSchema>;
export type Report = typeof reportsTable.$inferSelect;
export type InsertFinding = z.infer<typeof insertFindingSchema>;
export type Finding = typeof findingsTable.$inferSelect;
