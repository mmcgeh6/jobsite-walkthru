CREATE TABLE "findings" (
	"id" serial PRIMARY KEY NOT NULL,
	"report_id" integer NOT NULL,
	"finding_order" integer NOT NULL,
	"timestamp" text NOT NULL,
	"title" text NOT NULL,
	"location" text NOT NULL,
	"description" text NOT NULL,
	"status" text NOT NULL,
	"trade" text,
	"screenshot_path" text
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"id" serial PRIMARY KEY NOT NULL,
	"project_name" text,
	"walkthrough_date" text,
	"summary" text NOT NULL,
	"overall_status" text NOT NULL,
	"action_items_for_gc" jsonb NOT NULL,
	"pdf_path" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "findings_report_id_idx" ON "findings" USING btree ("report_id");