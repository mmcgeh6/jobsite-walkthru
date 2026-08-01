-- Report editing (card 86bb0vk6y). Three columns that together make a PDF a
-- rendering of the report rather than a frozen copy of what it said the day it
-- was generated.
--
-- Additive with defaults, so it is safe in Render's preDeploy window: the OLD
-- image runs against this schema for the few minutes before the new one goes
-- live, and it simply never selects these columns.
--
-- ROLLBACK: Render's rollback button does not revert schema. To undo by hand:
--   ALTER TABLE "reports" DROP COLUMN "pdf_revision";
--   ALTER TABLE "reports" DROP COLUMN "updated_at";
--   ALTER TABLE "reports" DROP COLUMN "revision";
-- Nothing is lost that was not created by this feature.

ALTER TABLE "reports" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "updated_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "pdf_revision" integer;--> statement-breakpoint

-- DEFAULT now() stamps every existing row with the moment this migration ran,
-- which would be a lie: those reports have never been edited. The API contract
-- says updated_at equals created_at until the first edit, so make that true
-- rather than merely documented.
UPDATE "reports" SET "updated_at" = "created_at";

-- pdf_revision is deliberately left NULL for every existing row, which marks
-- every existing PDF as stale and makes the download route rebuild it once, on
-- first request.
--
-- That is the intended effect, not a side effect. The status taxonomy change
-- (0006) moved 12 findings from NEEDS ATTENTION to PARTIALLY READY in the
-- database while every already-written PDF kept the old wording, with no
-- regeneration path in the codebase to fix them. This is that fix, and it needs
-- no backfill script: the six affected reports repair themselves the next time
-- anyone downloads one.
--
-- If regeneration fails for a report, the download route serves the existing
-- stale file and logs it, so the worst case here is the behaviour we already
-- had.
