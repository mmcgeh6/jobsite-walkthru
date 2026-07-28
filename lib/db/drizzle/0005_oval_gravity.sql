-- Additive only: one new table, its foreign keys and its indexes. Nothing
-- existing is altered and there is nothing to backfill.
--
-- That matters for the deploy window. Render runs migrations BEFORE the new
-- image goes live, so for a few minutes the old code runs against this schema.
-- The old code has never heard of report_jobs, so it is unaffected, and this
-- migration needs no expand/contract split. Contrast 0003/0004, which dropped a
-- column the old INSERT still named.
--
-- Rollback: DROP TABLE "report_jobs"; (Render's rollback button does not revert
-- schema, so this is here for whoever has to do it by hand.)
CREATE TABLE "report_jobs" (
	"id" serial PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"stage" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"project_id" integer,
	"new_project_name" text,
	"video_path" text NOT NULL,
	"original_filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"report_id" integer,
	"error" text,
	"created_by" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "report_jobs" ADD CONSTRAINT "report_jobs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_jobs" ADD CONSTRAINT "report_jobs_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_jobs" ADD CONSTRAINT "report_jobs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "report_jobs_status_idx" ON "report_jobs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "report_jobs_created_by_idx" ON "report_jobs" USING btree ("created_by");