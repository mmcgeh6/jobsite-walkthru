import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { DB_NOW_NAIVE } from "./sql-time";

// A jobsite. Reports group under one of these instead of carrying a hand-typed
// name, so the same site can be renamed, filtered on, and moved between without
// touching the reports themselves.
//
// `name` is deliberately NOT unique. The client confirmed that several distinct
// jobsites share a name (there are multiple locations called "Perry's") and that
// PMs disambiguate manually, e.g. "Perry's - Cypress Wood". A unique constraint
// would force two real, separate sites into one row. The cost is that the
// dropdown can show two identical entries, so creating a project whose name
// already exists warns rather than blocks.
//
// No `created_by`: nothing asks who created a project, and the report already
// records which PM walked the site.
export const projectsTable = pgTable("projects", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at").default(DB_NOW_NAIVE).notNull(),
});

export type Project = typeof projectsTable.$inferSelect;
