-- Files this system knowingly left in a folder the report has since left.
--
-- ADDITIVE ONLY: a new table, no column added to an existing one and no
-- constraint tightened on one, so the currently-deployed image is unaffected
-- during the window where it runs against this schema. It writes nothing here
-- and reads nothing here, and the new image treats an empty table as "nothing
-- abandoned", which is what an empty table means.
--
-- WHAT THE CHANGEOVER STILL DOES NOT COVER, said out loud rather than claimed
-- away: while the old image is still serving, it cannot write to this table, so
-- an orphan it creates goes unrecorded. That window introduces nothing new,
-- which is the part worth knowing. The old image REFUSES to re-file a delivered
-- report at all, so the case this table is named for cannot arise from it; the
-- lease-expiry orphan it can still produce was equally unrecorded before this
-- migration existed. The window makes the fix arrive late, not the defect
-- arrive early.
--
-- Rollback: `DROP TABLE report_abandoned_deliveries;`. Safe because no other
-- table references it and nothing outside the new image reads it. It destroys
-- the record of which files were stranded, which is the same thing that
-- happens when the report is deleted, so no other table becomes inconsistent.
--
-- `delivered_at` is NOT NULL deliberately: see the schema comment. It makes a
-- row for a path that was computed but never uploaded fail loudly rather than
-- send somebody hunting for a file that does not exist.

CREATE TABLE "report_abandoned_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"report_id" integer NOT NULL,
	"dropbox_path" text NOT NULL,
	"delivered_at" timestamp NOT NULL,
	"abandoned_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "report_abandoned_deliveries_report_path" UNIQUE("report_id","dropbox_path")
);
--> statement-breakpoint
ALTER TABLE "report_abandoned_deliveries" ADD CONSTRAINT "report_abandoned_deliveries_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE cascade ON UPDATE no action;
