ALTER TABLE "reports" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
-- There is no down migration and preDeploy only rolls forward, so read this
-- before reaching for Render's "rollback to previous deploy" button: that button
-- redeploys the OLD IMAGE against the NEW SCHEMA and does not revert this drop.
-- It turns the accepted 2-to-4-minute deploy window into a permanent outage.
-- Rolling back this release means restoring the column by hand first:
--
--   ALTER TABLE "reports" ADD COLUMN "project_name" text;
--   UPDATE "reports" r SET "project_name" = p."name"
--     FROM "projects" p WHERE p."id" = r."project_id";
--
-- That is not perfectly lossless: rows whose project_name was NULL or blank come
-- back reading "Unassigned", indistinguishable from a report that genuinely
-- pointed at a project with that name.
ALTER TABLE "reports" DROP COLUMN "project_name";