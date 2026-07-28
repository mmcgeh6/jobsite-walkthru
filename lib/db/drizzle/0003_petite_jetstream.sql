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
--
-- btrim(...) <> '' matters as much as IS NOT NULL. The project name is optional
-- free text in the shipped UI and nothing ever rejected '' or '   ', so a blank
-- name is reachable in production today. Left alone it would become a project row
-- with a blank name: invisible in the picker, impossible to rename or delete
-- (routes/projects.ts is read-only and the foreign key is ON DELETE restrict),
-- and blessed as valid forever by the NOT NULL in 0004. Blanks fall through to
-- the placeholder path below instead.
INSERT INTO "projects" ("name")
  SELECT DISTINCT btrim("project_name") FROM "reports"
  WHERE "project_name" IS NOT NULL AND btrim("project_name") <> '';--> statement-breakpoint
UPDATE "reports" AS r SET "project_id" = p."id"
  FROM "projects" AS p WHERE p."name" = btrim(r."project_name");--> statement-breakpoint
-- Safety net, load-bearing rather than defensive decoration: without it, 0004's
-- SET NOT NULL aborts the whole transaction and the Render preDeploy step fails
-- with an error that says nothing about which row caused it.
--
-- Written as one statement with a CTE, deliberately. The obvious two-statement
-- version (INSERT, then UPDATE ... = (SELECT id FROM projects WHERE name =
-- 'Unassigned')) is broken, because projects.name is NOT unique by design: if any
-- existing report is literally named "Unassigned", the DISTINCT insert above
-- already created that row and this creates a second, and the scalar subquery
-- then aborts the entire migration with "more than one row returned by a subquery
-- used as an expression". Carrying the id forward through RETURNING never looks
-- the name up, so no string a PM can type can break it.
--
-- It creates no row at all when every report already has a usable name, which is
-- the case in production today. It must not leave an empty placeholder project
-- sitting in the picker for no reason.
WITH placeholder AS (
  INSERT INTO "projects" ("name")
    SELECT 'Unassigned'
    WHERE EXISTS (SELECT 1 FROM "reports" WHERE "project_id" IS NULL)
  RETURNING "id"
)
UPDATE "reports" SET "project_id" = (SELECT "id" FROM placeholder)
  WHERE "project_id" IS NULL;