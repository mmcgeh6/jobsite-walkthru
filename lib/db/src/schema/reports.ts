import { pgTable, serial, text, integer, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const reportsTable = pgTable("reports", {
  id: serial("id").primaryKey(),
  projectName: text("project_name"),
  walkthroughDate: text("walkthrough_date"),
  summary: text("summary").notNull(),
  overallStatus: text("overall_status").notNull(),
  actionItemsForGc: jsonb("action_items_for_gc").notNull().$type<string[]>(),
  pdfPath: text("pdf_path"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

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
