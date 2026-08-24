ALTER TABLE "findings" ADD COLUMN "screenshot_rotation" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "findings" ADD COLUMN "unrotated_screenshot_path" text;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_screenshot_rotation_quarter_turn" CHECK ("findings"."screenshot_rotation" IN (0, 90, 180, 270));--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_rotation_source_agrees" CHECK (("findings"."screenshot_rotation" = 0) = ("findings"."unrotated_screenshot_path" IS NULL));