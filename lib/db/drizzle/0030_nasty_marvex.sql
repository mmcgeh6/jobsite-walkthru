-- One report job per (owner, idempotency key), so a resend whose answer was
-- lost cannot queue a second report.
--
-- Safe in the window where the OLD image runs against this schema, which is
-- every deploy here because migrations run before the new image goes live: the
-- column is nullable with no default and no backfill, so the old code's inserts
-- write NULL, and Postgres treats NULLs as distinct, so no two of them ever
-- conflict. That is also why the constraint needs no WHERE predicate.
--
-- Reversal is `ALTER TABLE report_jobs DROP CONSTRAINT
-- report_jobs_owner_idempotency_key, DROP COLUMN idempotency_key;` and it
-- loses nothing but the fence.
ALTER TABLE "report_jobs" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "report_jobs" ADD CONSTRAINT "report_jobs_owner_idempotency_key" UNIQUE("created_by","idempotency_key");