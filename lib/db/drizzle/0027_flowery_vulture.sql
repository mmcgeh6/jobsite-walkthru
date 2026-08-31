ALTER TABLE "dropbox_active_renderer" ALTER COLUMN "activated_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "created_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "report_abandoned_deliveries" ALTER COLUMN "abandoned_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "report_dropbox_syncs" ALTER COLUMN "updated_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "report_jobs" ALTER COLUMN "created_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "report_jobs" ALTER COLUMN "updated_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "finding_frame_candidates" ALTER COLUMN "created_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "findings" ALTER COLUMN "created_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "reports" ALTER COLUMN "created_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "reports" ALTER COLUMN "updated_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "created_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "created_at" SET DEFAULT (now() AT TIME ZONE 'UTC');--> statement-breakpoint
ALTER TABLE "walkthrough_archives" ALTER COLUMN "archived_at" SET DEFAULT (now() AT TIME ZONE 'UTC');