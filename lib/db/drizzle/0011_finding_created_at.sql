-- Card 86bb8wxbu: the day each finding entered the report.
--
-- drizzle-kit generated this as a single statement:
--
--   ALTER TABLE "findings" ADD COLUMN "created_at" timestamp DEFAULT now() NOT NULL;
--
-- which is wrong here, and quietly. `now()` stamps every finding that already
-- exists with the moment of this deploy, so a report walked in June would show
-- all of its findings as added today. That is exactly the case the card's
-- fourth acceptance criterion forbids, and nothing about it fails: the column
-- is populated, the constraint holds, and every date on every historical
-- report is a lie. The four statements below add the column empty, backfill it
-- from the finding's own report, and only then tighten.
--
-- ROLLBACK: do nothing. There is no schema step to undo.
--
-- Render's rollback button does not revert schema, and it does not need to
-- here: the old image does not know this column exists, and the DEFAULT below
-- fills it on every insert the old code makes. Rolling the image back leaves a
-- working system with one column nobody reads.
--
-- An earlier version of this comment told the operator to run
--   ALTER TABLE "findings" DROP COLUMN "created_at";
-- which is gratuitously destructive and was caught in review. Running it during
-- an image rollback destroys the recorded add-date of every finding created
-- since this deploy, and those are the only ones whose true date is NOT
-- reconstructible: the backfill can recover a pre-existing finding's date from
-- its parent report, but a finding added by a PM three days after the report
-- was generated has no other record of when it appeared. The instruction would
-- have destroyed data to undo a change that does not need undoing.
--
-- If the feature is ever permanently reverted, dropping the column is a
-- separate, deliberate decision that should carry its own migration and its own
-- conversation about whether those dates are worth keeping.
--
-- The tightening to NOT NULL ships in the SAME migration as the expand, against
-- this repo's usual expand/contract preference, and that is safe for a specific
-- reason worth stating: migrations run BEFORE the new image is live, so during
-- the window the OLD code is inserting findings, and the old code does not know
-- this column exists. It omits it from its INSERT, the DEFAULT fills it, and
-- the constraint is never reachable by the running code. Expand/contract buys
-- nothing here.
--
-- Note what this rationale is NOT. It is not "another session could observe the
-- state between SET DEFAULT and SET NOT NULL": drizzle runs every pending
-- migration inside one transaction and ALTER TABLE holds ACCESS EXCLUSIVE
-- throughout, so a concurrent insert blocks rather than interleaves. The
-- statements are split because of the back-stamping above, and only that.
ALTER TABLE "findings" ADD COLUMN "created_at" timestamp;
--> statement-breakpoint
-- Backfilled from the parent report rather than from now(). `reports.created_at`
-- means "when the walkthrough was processed" and never moves, so it is the
-- closest true answer available for a finding that predates this column.
UPDATE "findings" f
  SET "created_at" = r."created_at"
  FROM "reports" r
  WHERE f."report_id" = r."id" AND f."created_at" IS NULL;
--> statement-breakpoint
-- The default is set BEFORE the NOT NULL so the constraint is never reachable
-- without one, whatever order a future reader assumes these run in.
--
-- now() is transaction-start time, so a finding written by the generation
-- pipeline shares its parent report's created_at exactly. That is what makes
-- new rows continuous with the backfilled ones. Do not "correct" it to
-- clock_timestamp().
ALTER TABLE "findings" ALTER COLUMN "created_at" SET DEFAULT now();
--> statement-breakpoint
ALTER TABLE "findings" ALTER COLUMN "created_at" SET NOT NULL;
