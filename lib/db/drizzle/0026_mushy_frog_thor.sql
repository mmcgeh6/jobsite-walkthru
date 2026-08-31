ALTER TABLE "walkthrough_archives" ADD COLUMN "dropbox_id" text;--> statement-breakpoint
ALTER TABLE "walkthrough_archives" ADD COLUMN "dropbox_rev" text;--> statement-breakpoint
ALTER TABLE "walkthrough_archives" ADD COLUMN "dropbox_path_root" text;--> statement-breakpoint
ALTER TABLE "walkthrough_archives" ADD COLUMN "purged_at" timestamp;