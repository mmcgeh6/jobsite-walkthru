CREATE TABLE "projects" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "project_id" integer;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reports_project_id_idx" ON "reports" USING btree ("project_id");--> statement-breakpoint
-- Everything below this line is hand-written. drizzle-kit generates the DDL
-- above from the schema, but it has no way to know the existing rows need their
-- free-text project_name turned into a project row. 0004 then sets project_id
-- NOT NULL and drops project_name, and the migrator runs every pending migration
-- inside ONE transaction, so this backfill and that tightening either both land
-- or neither does.
--
-- DISTINCT is load-bearing. Production currently has four reports sharing the
-- string "ALPHA - Field test rerun (prompt v2)"; without DISTINCT that becomes
-- four project rows and the UPDATE below joins ambiguously.
INSERT INTO "projects" ("name")
  SELECT DISTINCT "project_name" FROM "reports" WHERE "project_name" IS NOT NULL;--> statement-breakpoint
UPDATE "reports" AS r SET "project_id" = p."id"
  FROM "projects" AS p WHERE p."name" = r."project_name";--> statement-breakpoint
-- Safety net, load-bearing rather than defensive decoration: the project name is
-- an OPTIONAL free-text field in the shipped UI, so a report with a NULL
-- project_name is reachable in production right now. Without this, 0004's SET
-- NOT NULL aborts the whole transaction and the Render preDeploy step fails with
-- an error that says nothing about which row caused it.
--
-- Written as INSERT ... WHERE EXISTS so it creates no row at all when every
-- report already has a name, which is the case today. It must not leave an empty
-- "Unassigned" project sitting in the dropdown for no reason.
INSERT INTO "projects" ("name")
  SELECT 'Unassigned' WHERE EXISTS (SELECT 1 FROM "reports" WHERE "project_id" IS NULL);--> statement-breakpoint
UPDATE "reports" SET "project_id" = (SELECT "id" FROM "projects" WHERE "name" = 'Unassigned')
  WHERE "project_id" IS NULL;