CREATE TABLE "dropbox_active_renderer" (
	"id" integer PRIMARY KEY NOT NULL,
	"layout_version" text NOT NULL,
	"activated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dropbox_active_renderer_single_row" CHECK ("dropbox_active_renderer"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "report_dropbox_syncs" ADD COLUMN "declined_layout_version" text;