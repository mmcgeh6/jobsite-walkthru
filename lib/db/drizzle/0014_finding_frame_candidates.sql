-- Card 86bbjgdt4: the alternate frames a project manager can choose between.
--
-- Additive only. No column is dropped and no existing row is touched, so a
-- rollback of the code that reads this table leaves the table sitting unused
-- rather than leaving anything broken. Nothing to restore. One consequence of a
-- rollback worth knowing: the reclamation stops running, so the directories
-- these rows name leak until the code is rolled forward.
--
-- WHY A TABLE AND NOT A DIRECTORY LISTING, because that was the first design
-- and review killed it for two reasons that a schema is the only answer to.
--
-- `offset_ms` is where in the walkthrough this frame was taken. A filename
-- cannot carry it, and the walkthrough video is deleted within an hour of
-- generation, so an offset not written here is unrecoverable. Milliseconds as
-- an integer rather than seconds as a float or a numeric: exact, and it never
-- arrives from the driver as a string.
--
-- The row is also the authorization. Deriving a filesystem path from a
-- finding's stored screenshot_path makes a database string an input at the
-- filesystem boundary, which is the hazard report-artifacts.ts already carries
-- seventy lines of realpath containment for. A row keyed by (finding, index) is
-- looked up rather than computed.
--
-- `expires_at` is a column rather than the file's mtime because the surface has
-- to be able to say WHY a strip is gone, and a sweep that has not run yet must
-- not make an expired frame look available. `reclaimed_at` is set when the files
-- go and the ROW SURVIVES, because deleting it makes "there were frames and they
-- are gone" indistinguishable from "this report predates the feature", which is
-- the wrong sentence to show a PM.
--
-- The expiry index is PARTIAL, on the predicate the reclamation actually uses.
-- Tombstones only accumulate, so a plain index would carry a range that grows
-- for ever with rows every query must then discard.
--
-- ON DELETE CASCADE from findings, matching findings -> reports. The files are
-- reclaimed by a sweep rather than by this constraint, so a row outliving its
-- finding would be a pointer to bytes nothing can reach, and the cascade is also
-- what bounds the tombstones.

CREATE TABLE "finding_frame_candidates" (
	"id" serial PRIMARY KEY NOT NULL,
	"finding_id" integer NOT NULL,
	"frame_index" integer NOT NULL,
	"path" text NOT NULL,
	"thumb_path" text NOT NULL,
	"offset_ms" integer NOT NULL,
	"expires_at" timestamp NOT NULL,
	"reclaimed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "finding_frame_candidates" ADD CONSTRAINT "finding_frame_candidates_finding_id_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "public"."findings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "finding_frame_candidates_finding_id_idx" ON "finding_frame_candidates" USING btree ("finding_id");--> statement-breakpoint
CREATE INDEX "finding_frame_candidates_live_expiry_idx" ON "finding_frame_candidates" USING btree ("expires_at") WHERE "finding_frame_candidates"."reclaimed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "finding_frame_candidates_finding_id_frame_index_idx" ON "finding_frame_candidates" USING btree ("finding_id","frame_index");