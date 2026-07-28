-- Data-only migration. No column, table, index or constraint changes: both
-- reports.overall_status and findings.status are plain `text`, never a Postgres
-- enum, so unifying the vocabulary is a rewrite of stored values rather than a
-- type change. Hand-written with `drizzle-kit generate --custom` for exactly
-- that reason: the schema is unchanged, so an ordinary generate produces nothing.
--
-- Findings used to grade NOT READY / NEEDS ATTENTION / READY while the report
-- they belong to graded NOT READY / PARTIALLY READY / READY. The same amber
-- state therefore had two names depending on where you read it. The client
-- agreed on exactly three, everywhere: NOT READY / PARTIALLY READY / COMPLETE.
--
-- DEPLOY WINDOW. Render applies this before the new image goes live, so for a
-- few minutes the old code reads these new values. Checked, and it degrades
-- rather than breaking: the web badge falls through to a neutral badge for an
-- unrecognised value, the PDF badge defaults to grey, and the Zod enums in
-- gemini.ts validate model OUTPUT, never database reads, so no read path throws.
-- The one visible effect is GET /api/reports/stats reporting 0 in a bucket for
-- those minutes, on fields no client reads today.
--
-- Row counts in production when this was written: reports had 4 NOT READY and
-- 2 PARTIALLY READY; findings had 42 NOT READY and 12 NEEDS ATTENTION. No row
-- has ever carried READY, so the second and third statements are expected to
-- match nothing today. They are here because they must run on any environment
-- that does have such rows, and because a migration that is only correct against
-- one snapshot of the data is not correct.
--
-- Rollback (Render's rollback button does NOT revert schema or data):
--   UPDATE "findings" SET "status" = 'NEEDS ATTENTION' WHERE "status" = 'PARTIALLY READY';
--   UPDATE "findings" SET "status" = 'READY'           WHERE "status" = 'COMPLETE';
--   UPDATE "reports"  SET "overall_status" = 'READY'   WHERE "overall_status" = 'COMPLETE';
-- The finding rollback is lossy in one direction: it cannot tell a row that was
-- always PARTIALLY READY from one migrated out of NEEDS ATTENTION, because
-- findings had no PARTIALLY READY rows before this ran. That holds today and
-- stops holding the moment the first new report is generated.

UPDATE "findings" SET "status" = 'PARTIALLY READY' WHERE "status" = 'NEEDS ATTENTION';
--> statement-breakpoint
UPDATE "findings" SET "status" = 'COMPLETE' WHERE "status" = 'READY';
--> statement-breakpoint
UPDATE "reports" SET "overall_status" = 'COMPLETE' WHERE "overall_status" = 'READY';
