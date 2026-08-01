-- Who last changed what a report says (card 86bb0vk6y).
--
-- 0007 added `revision` and `updated_at`, so the database already knew that a
-- report had been edited and when. It did not know by whom. Any signed-in PM
-- can edit any report, and a report is what a general contractor acts on, so a
-- statement that turns out to be wrong needs to be traceable to the person who
-- wrote it rather than to the person whose video it came from (`created_by`).
--
-- Nullable with no backfill, permanently. Every report that predates this
-- column has genuinely never been edited by anyone we can name, and inventing a
-- value would be a lie of exactly the kind this column exists to prevent.
--
-- Additive and nullable, so the OLD image runs against it unharmed during
-- Render's preDeploy window: it never selects the column, and its inserts name
-- their columns explicitly.
--
-- SET NULL rather than CASCADE on the foreign key, matching created_by: a PM
-- leaving the company must not delete a client's readiness reports. The cost is
-- that deleting a user erases who edited what, so deactivate rather than delete
-- if that attribution ever has to survive.
--
-- ROLLBACK: Render's rollback button does not revert schema. To undo by hand:
--   ALTER TABLE "reports" DROP CONSTRAINT "reports_updated_by_users_id_fk";
--   ALTER TABLE "reports" DROP COLUMN "updated_by";
-- Only attribution created by this feature is lost.

ALTER TABLE "reports" ADD COLUMN "updated_by" integer;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
