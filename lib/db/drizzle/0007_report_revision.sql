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
--
-- The WHERE clause makes the statement safe to replay rather than merely
-- unreachable twice. Drizzle wraps a migration in a transaction, so a re-run
-- would fail on the ADD COLUMN above and roll this back with it, but CLAUDE.md
-- documents raising a journal `when` as a live way to get a .sql offered again,
-- and an unscoped version of this would then reset updated_at on every edited
-- report and destroy exactly the history the column exists to hold.
UPDATE "reports" SET "updated_at" = "created_at" WHERE "revision" = 1;

-- Existing PDFs are marked CURRENT, not stale.
--
-- An earlier version of this migration left pdf_revision NULL so that every
-- already-written PDF would rebuild on its first download, repairing the six
-- left stale by the status taxonomy change in 0006. Adversarial review killed
-- that, for two reasons, and both are about rewriting documents nobody asked to
-- have rewritten:
--
--   1. A re-render can be WORSE than the file it replaces. generatePdf skips a
--      screenshot whose recorded path no longer resolves, so a report whose
--      frames were cleaned up renders successfully with the images missing, and
--      the rename destroys the copy that still had them. A successful render is
--      indistinguishable from a good one, so the stale-file fallback in
--      ensure-fresh-pdf.ts never fires.
--   2. The finding header changed from the model-supplied id to display order
--      in this same release, so a re-render renumbers findings. A general
--      contractor holding "#3, #7, #7" would download "#1, #2, #3" for the same
--      findings, under an unchanged "Revision 1", which is precisely what the
--      revision line exists to prevent.
--
-- The staleness this drops is genuinely harmless: spike 86bb52qmj checked every
-- affected report and all six are internal test artifacts (five "ALPHA - Field
-- test" runs and one QA verification), none delivered to a general contractor.
--
-- Nothing is given up permanently. The moment anyone EDITS one of these
-- reports, revision moves past pdf_revision and the download route rebuilds it,
-- which is the case this card was actually written for.
UPDATE "reports" SET "pdf_revision" = "revision" WHERE "pdf_path" IS NOT NULL;
