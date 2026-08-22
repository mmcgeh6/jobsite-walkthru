ALTER TABLE "finding_frame_candidates" ADD COLUMN "chosen_at" timestamp;--> statement-breakpoint
ALTER TABLE "findings" ADD COLUMN "original_screenshot_path" text;