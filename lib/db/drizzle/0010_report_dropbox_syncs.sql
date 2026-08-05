-- Card 86bb0vkkq: sync state for the Dropbox PDF push.
--
-- Purely additive, which is what makes it safe in Render's preDeploy window.
-- Migrations run BEFORE the new image is live, so for a few minutes the old
-- code runs against this schema. The old code neither reads nor writes this
-- table, and no existing table is altered, so that window is a no-op.
--
-- Rollback, if it is ever needed: DROP TABLE "report_dropbox_syncs";
-- Nothing else references it and no other table changed. What is lost is the
-- record of which reports were already pushed, so the sweeper would re-upload
-- every report once. Every upload is mode=overwrite against a path stored in
-- this same table, so a re-upload after a drop lands on a recomputed path,
-- which for a jobsite renamed since its first sync is a different folder.

CREATE TABLE "report_dropbox_syncs" (
	"report_id" integer PRIMARY KEY NOT NULL,
	"synced_revision" integer,
	"synced_at" timestamp,
	"behind_since" timestamp,
	"dropbox_path" text,
	"retry_after" timestamp,
	"permanent_failures" integer DEFAULT 0 NOT NULL,
	"transient_failures" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "report_dropbox_syncs" ADD CONSTRAINT "report_dropbox_syncs_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "report_dropbox_syncs_behind_since_idx" ON "report_dropbox_syncs" USING btree ("behind_since");